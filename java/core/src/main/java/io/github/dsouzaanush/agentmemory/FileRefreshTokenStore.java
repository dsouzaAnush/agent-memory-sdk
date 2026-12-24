// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.lang.System.Logger;
import java.lang.System.Logger.Level;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;

/**
 * {@link RefreshTokenStore} over one 0600 JSON file per user. Saves and
 * compare-and-deletes are serialized across processes with an OS file lock.
 * Plaintext: for local development and demos only.
 */
public final class FileRefreshTokenStore implements RefreshTokenStore {
  /**
   * One in-JVM lock per directory, shared by every store on it: {@link FileChannel#lock()} throws
   * (rather than waits) when this JVM already holds the directory's lock through another store.
   */
  private static final Map<Path, ReentrantLock> DIRECTORY_LOCKS = new ConcurrentHashMap<>();

  private final Path dir;
  private final ReentrantLock dirLock;
  private final Logger logger;

  public FileRefreshTokenStore(Path directory) {
    this(directory, System.getLogger(FileRefreshTokenStore.class.getName()));
  }

  /** {@code logger} receives the token-delete audit records (never the token). */
  public FileRefreshTokenStore(Path directory, Logger logger) {
    this.dir = Stores.privateDir(directory);
    Path key;
    try {
      key = dir.toRealPath();
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
    this.dirLock = DIRECTORY_LOCKS.computeIfAbsent(key, k -> new ReentrantLock());
    this.logger = logger;
  }

  @Override
  public Optional<String> load(String orgId, String userId) {
    Path path = path(orgId, userId);
    String text;
    try {
      text = Files.readString(path);
    } catch (NoSuchFileException e) {
      return Optional.empty();
    } catch (IOException e) {
      text = "";
    }
    Map<String, Object> data = Json.objectOrNull(text);
    if (data == null) {
      logger.log(Level.WARNING, "refresh-token file unreadable or corrupt; treating as absent: " + path.getFileName());
      return Optional.empty();
    }
    return data.get("refresh_token") instanceof String token && !token.isEmpty() ? Optional.of(token) : Optional.empty();
  }

  @Override
  public void save(String orgId, String userId, String refreshToken) {
    if (refreshToken == null || refreshToken.isEmpty()) throw new IllegalArgumentException("refreshToken must be non-empty");
    Path path = path(orgId, userId);
    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("org_id", orgId);
    payload.put("user_id", userId);
    payload.put("refresh_token", refreshToken);
    locked(
        () -> {
          Stores.writeAtomic(path, payload);
          return null;
        });
  }

  @Override
  public void delete(String orgId, String userId) {
    Path path = path(orgId, userId);
    String outcome =
        locked(
            () -> {
              try {
                return Files.deleteIfExists(path) ? "deleted" : "absent";
              } catch (IOException e) {
                throw new UncheckedIOException(e);
              }
            });
    Stores.auditDelete(logger, "file", orgId, userId, outcome, false);
  }

  @Override
  public void delete(String orgId, String userId, String ifToken) {
    Path path = path(orgId, userId);
    String outcome =
        locked(
            () -> {
              Optional<String> current = load(orgId, userId);
              if (current.isEmpty()) return "absent";
              if (!current.get().equals(ifToken)) return "skipped_token_changed";
              try {
                Files.deleteIfExists(path);
              } catch (IOException e) {
                throw new UncheckedIOException(e);
              }
              return "deleted";
            });
    Stores.auditDelete(logger, "file", orgId, userId, outcome, true);
  }

  private Path path(String orgId, String userId) {
    Stores.key(orgId, userId);
    return dir.resolve(Stores.hashedName(orgId, userId));
  }

  /** Run {@code work} holding the directory's exclusive lock (in this JVM, then across processes). */
  private <T> T locked(Supplier<T> work) {
    dirLock.lock();
    try {
      return osLocked(work);
    } finally {
      dirLock.unlock();
    }
  }

  private <T> T osLocked(Supplier<T> work) {
    try (FileChannel channel = FileChannel.open(dir.resolve(".lock"), StandardOpenOption.CREATE, StandardOpenOption.WRITE)) {
      FileLock lock = channel.lock();
      try {
        return work.get();
      } finally {
        lock.release();
      }
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }
}
