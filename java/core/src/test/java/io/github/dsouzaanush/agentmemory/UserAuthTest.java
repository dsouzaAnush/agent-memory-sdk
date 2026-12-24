// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.dsouzaanush.agentmemory.FakeContextService.Reply;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class UserAuthTest {
  private final FakeContextService beacon = new FakeContextService();

  @Test
  void aRotatedRefreshTokenIsStoredBeforeLegTwoAndTheUserIsTheOwner(@TempDir Path dir) {
    beacon.on(
        "POST",
        "/services/oauth2/token",
        call ->
            Reply.json(
                200,
                Map.of(
                    "access_token", "core-token",
                    "refresh_token", "rt-2",
                    "instance_url", FakeContextService.INSTANCE_URL,
                    "id", "https://login.salesforce.com/id/" + FakeContextService.ORG_ID + "/" + FakeContextService.USER_ID)));
    FileRefreshTokenStore store = new FileRefreshTokenStore(dir);
    store.save(FakeContextService.ORG_ID, FakeContextService.USER_ID, "rt-1");
    UserContextAuth auth =
        UserContextAuth.fromStore(
            store,
            FakeContextService.ORG_ID,
            FakeContextService.USER_ID,
            UserContextAuth.builder().consumerKey("consumer-key").loginUrl(FakeContextService.LOGIN_HOST).aid("support-bot").transport(beacon));

    assertEquals("beacon-token", auth.getToken());
    assertEquals(FakeContextService.USER_ID, auth.userId());
    assertEquals(Optional.of("rt-2"), store.load(FakeContextService.ORG_ID, FakeContextService.USER_ID));
    String grant = beacon.calls("POST", "/services/oauth2/token").get(0).rawBody();
    assertTrue(grant.contains("grant_type=refresh_token") && grant.contains("refresh_token=rt-1"), grant);
    assertTrue(beacon.calls("POST", "/services/a360/token").get(0).rawBody().contains("xid=" + FakeContextService.USER_ID));
  }

  @Test
  void aRevokedRefreshTokenIsDiscardedAndAsksForSignIn(@TempDir Path dir) {
    beacon.on("POST", "/services/oauth2/token", call -> Reply.json(400, Map.of("error", "invalid_grant", "error_description", "expired")));
    InMemoryRefreshTokenStore store = new InMemoryRefreshTokenStore();
    store.save("org", "user", "rt-dead");
    UserContextAuth auth =
        UserContextAuth.fromStore(
            store, "org", "user", UserContextAuth.builder().consumerKey("ck").loginUrl(FakeContextService.LOGIN_HOST).aid("support-bot").transport(beacon));
    assertThrows(ReauthRequired.class, auth::getToken);
    assertEquals(Optional.empty(), store.load("org", "user"));
  }

  @Test
  void aRefreshTokenRevokedDuringTheRefreshWindowStillAsksForSignIn() {
    // A 2-minute token is inside the 5-minute refresh window, so the second getToken refreshes.
    beacon.on("POST", "/services/a360/token", 1, call -> Reply.json(200, Map.of("access_token", "beacon-token", "instance_url", FakeContextService.BASE_URL, "expires_in", 120)));
    InMemoryRefreshTokenStore store = new InMemoryRefreshTokenStore();
    store.save(FakeContextService.ORG_ID, FakeContextService.USER_ID, "rt-1");
    UserContextAuth auth =
        UserContextAuth.fromStore(
            store,
            FakeContextService.ORG_ID,
            FakeContextService.USER_ID,
            UserContextAuth.builder().consumerKey("ck").loginUrl(FakeContextService.LOGIN_HOST).aid("support-bot").transport(beacon));
    assertEquals("beacon-token", auth.getToken());
    beacon.on("POST", "/services/oauth2/token", call -> Reply.json(400, Map.of("error", "invalid_grant", "error_description", "revoked")));
    assertThrows(ReauthRequired.class, auth::getToken);
  }

  @Test
  void theFileStoreKeepsTokensPrivateAndDeletesOnlyTheTokenItWasGiven(@TempDir Path dir) throws Exception {
    FileRefreshTokenStore store = new FileRefreshTokenStore(dir.resolve("tokens"));
    store.save("org", "user", "rt-1");
    try (var files = Files.list(dir.resolve("tokens"))) {
      // The token file, not the directory's empty ".lock" file (listing order varies by filesystem).
      Path file = files.filter(p -> Files.isRegularFile(p) && !p.getFileName().toString().startsWith(".")).findFirst().orElseThrow();
      assertFalse(file.getFileName().toString().contains("user"), "file names are hashed");
      assertEquals(Set.of(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE), Files.getPosixFilePermissions(file));
    }
    assertEquals(
        Set.of(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE, PosixFilePermission.OWNER_EXECUTE),
        Files.getPosixFilePermissions(dir.resolve("tokens")));
    store.delete("org", "user", "rt-other");
    assertEquals(Optional.of("rt-1"), store.load("org", "user"));
    store.delete("org", "user", "rt-1");
    assertEquals(Optional.empty(), store.load("org", "user"));
  }

  @Test
  void aLoginStateIsConsumedOnce(@TempDir Path dir) {
    FileLoginStateStore store = new FileLoginStateStore(dir);
    AuthorizationRequest request = new AuthorizationRequest("https://login.salesforce.com/authorize", "state-1", "verifier", "https://app.example/cb");
    store.save(request);
    assertEquals(Optional.of(request), store.consume("state-1"));
    assertEquals(Optional.empty(), store.consume("state-1"));
    assertTrue(request.toString().indexOf("verifier") < 0, "toString redacts the verifier");
  }

  @Test
  void twoStoresOnOneDirectorySerializeInsteadOfFailing(@TempDir Path dir) throws Exception {
    FileRefreshTokenStore first = new FileRefreshTokenStore(dir.resolve("tokens"));
    FileRefreshTokenStore second = new FileRefreshTokenStore(dir.resolve("tokens"));
    ExecutorService pool = Executors.newFixedThreadPool(8);
    try {
      List<Future<?>> saves = new ArrayList<>();
      for (int i = 0; i < 64; i++) {
        FileRefreshTokenStore store = i % 2 == 0 ? first : second;
        String user = "user-" + (i % 4);
        String token = "rt-" + i;
        saves.add(pool.submit(() -> store.save("org", user, token)));
      }
      for (Future<?> save : saves) save.get();
    } finally {
      pool.shutdown();
    }
    for (int u = 0; u < 4; u++) assertTrue(first.load("org", "user-" + u).isPresent());
  }
}
