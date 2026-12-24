// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.lang.System.Logger;
import java.lang.System.Logger.Level;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;

/** Shared pieces of the token and login-state stores. */
final class Stores {
  private static final boolean POSIX = FileSystems.getDefault().supportedFileAttributeViews().contains("posix");

  private Stores() {}

  static String key(String orgId, String userId) {
    if (orgId == null || orgId.isEmpty() || userId == null || userId.isEmpty()) {
      throw new IllegalArgumentException("orgId and userId must both be non-empty");
    }
    return orgId + "\0" + userId;
  }

  static void auditDelete(Logger logger, String store, String orgId, String userId, String outcome, boolean conditional) {
    logger.log(
        Level.INFO,
        "audit: refresh_token delete store=" + store + " org_id=" + orgId + " user_id=" + userId
            + " token_type=refresh_token conditional=" + conditional + " outcome=" + outcome);
  }

  /** File name for {@code parts}: an unsalted SHA-256 for path safety only; the 0700 directory is the protection. */
  static String hashedName(String... parts) {
    return HexFormat.of().formatHex(Secrets.sha256(String.join("\0", parts).getBytes(StandardCharsets.UTF_8))) + ".json";
  }

  static Path privateDir(Path dir) {
    try {
      if (POSIX) {
        Files.createDirectories(dir, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
      } else {
        Files.createDirectories(dir);
      }
      return dir;
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  /** Write JSON (mode 0600) so readers see the old or the new file, never a partial one. */
  static void writeAtomic(Path path, Map<String, Object> payload) {
    Path tmp = path.resolveSibling(path.getFileName() + ".tmp-" + UUID.randomUUID());
    try {
      if (POSIX) {
        Files.createFile(tmp, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
      } else {
        Files.createFile(tmp);
      }
      Files.writeString(tmp, Json.write(payload), StandardOpenOption.WRITE, StandardOpenOption.SYNC);
      try {
        Files.move(tmp, path, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
      } catch (AtomicMoveNotSupportedException e) {
        Files.move(tmp, path, StandardCopyOption.REPLACE_EXISTING);
      }
    } catch (IOException e) {
      try {
        Files.deleteIfExists(tmp);
      } catch (IOException ignored) {
        // The write already failed; that error is the one to report.
      }
      throw new UncheckedIOException(e);
    }
  }

  /** The file as a JSON object; null when it is missing, unreadable or not an object. */
  static Map<String, Object> readJson(Path path) {
    try {
      return Json.objectOrNull(Files.readString(path));
    } catch (IOException e) {
      return null;
    }
  }
}
