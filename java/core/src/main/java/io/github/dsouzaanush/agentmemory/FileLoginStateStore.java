// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.io.IOException;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

/**
 * {@link LoginStateStore} over one 0600 JSON file per login. Works across
 * processes sharing the directory: {@code consume} claims the file with an atomic
 * rename, so only one caller wins. Secrets are stored in plaintext.
 */
public final class FileLoginStateStore implements LoginStateStore {
  private final Path dir;
  private final long ttlMillis;

  public FileLoginStateStore(Path directory) {
    this(directory, DEFAULT_STATE_TTL_S);
  }

  public FileLoginStateStore(Path directory, long expirationSeconds) {
    this.dir = Stores.privateDir(directory);
    this.ttlMillis = expirationSeconds * 1000;
  }

  @Override
  public void save(AuthorizationRequest request) {
    purgeExpired();
    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("url", request.url());
    payload.put("state", request.state());
    payload.put("code_verifier", request.codeVerifier());
    payload.put("redirect_uri", request.redirectUri());
    payload.put("expires_at", (System.currentTimeMillis() + ttlMillis) / 1000.0);
    Stores.writeAtomic(dir.resolve(Stores.hashedName(request.state())), payload);
  }

  @Override
  public Optional<AuthorizationRequest> consume(String state) {
    Path path = dir.resolve(Stores.hashedName(state));
    Path claimed = path.resolveSibling(path.getFileName() + ".claimed-" + UUID.randomUUID());
    try {
      Files.move(path, claimed, StandardCopyOption.ATOMIC_MOVE); // exactly one caller can win
    } catch (IOException e) {
      return Optional.empty();
    }
    Map<String, Object> data = Stores.readJson(claimed);
    try {
      Files.deleteIfExists(claimed);
    } catch (IOException ignored) {
      // Claimed already: no other caller can consume it.
    }
    if (data == null || expiresAt(data) * 1000 <= System.currentTimeMillis()) return Optional.empty();
    return Optional.of(
        new AuthorizationRequest(
            String.valueOf(data.get("url")),
            String.valueOf(data.get("state")),
            String.valueOf(data.get("code_verifier")),
            String.valueOf(data.get("redirect_uri"))));
  }

  private static double expiresAt(Map<String, Object> data) {
    return data.get("expires_at") instanceof Number n ? n.doubleValue() : 0;
  }

  private void purgeExpired() {
    long now = System.currentTimeMillis();
    try (DirectoryStream<Path> files = Files.newDirectoryStream(dir, "*.json")) {
      for (Path file : files) {
        Map<String, Object> data = Stores.readJson(file);
        if (data != null && expiresAt(data) * 1000 <= now) Files.deleteIfExists(file);
      }
    } catch (IOException ignored) {
      // Purging is housekeeping; a failure must not block a sign-in.
    }
  }
}
