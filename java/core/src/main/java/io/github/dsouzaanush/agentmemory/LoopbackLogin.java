// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.awt.Desktop;
import java.io.IOException;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The interactive loopback login. Resolves when the browser callback carrying our
 * {@code state} arrives, or fails after the timeout. Stray requests (wrong path
 * or state) are refused and the listener keeps waiting, so they can neither end
 * the wait nor overwrite a valid callback.
 */
final class LoopbackLogin {
  private LoopbackLogin() {}

  static Map<String, Object> run(UserContextAuth.LoginOptions o, String loginUrl) {
    String redirectUri = "http://localhost:" + o.port + "/callback";
    String verifier = Pkce.newVerifier();
    String state = Pkce.newState();
    CompletableFuture<Map<String, String>> callback = new CompletableFuture<>();
    AtomicBoolean done = new AtomicBoolean();
    HttpServer server;
    try {
      server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), o.port), 0);
    } catch (IOException e) {
      // No fallback port: the redirect_uri must exactly match a callback URL on the ECA.
      throw new IllegalStateException(
          "Cannot listen on 127.0.0.1:" + o.port + " for the Salesforce login callback (" + e.getMessage() + "). "
              + "Free the port, or pass a different port and register http://localhost:<port>/callback on the ECA.",
          e);
    }
    server.createContext(
        "/",
        exchange -> {
          try (exchange) {
            if (!"/callback".equals(exchange.getRequestURI().getPath())) {
              respond(exchange, 404, "");
              return;
            }
            Map<String, String> params = query(exchange.getRequestURI().getRawQuery());
            if (done.get() || !Pkce.sameSecret(params.getOrDefault("state", ""), state) || !done.compareAndSet(false, true)) {
              respond(exchange, 400, "Unexpected request.");
              return;
            }
            respond(exchange, 200, "Authentication complete. You can close this window.");
            callback.complete(params);
          }
        });
    server.start();
    Map<String, String> params;
    try {
      String url =
          Pkce.authorizeUrl(
              loginUrl, o.consumerKey, redirectUri, o.scope == null ? Pkce.DEFAULT_LOGIN_SCOPE : o.scope, state, verifier);
      java.util.function.Consumer<String> open = o.openBrowser == null ? LoopbackLogin::openInBrowser : o.openBrowser;
      open.accept(url);
      params = callback.get(o.timeout.toMillis(), TimeUnit.MILLISECONDS);
    } catch (TimeoutException e) {
      throw new IllegalStateException("Timed out waiting for the Salesforce login callback", e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException("Interrupted while waiting for the Salesforce login callback", e);
    } catch (ExecutionException e) {
      throw new IllegalStateException("Salesforce login callback failed", e.getCause());
    } finally {
      server.stop(0);
    }
    if (params.get("error") != null && !params.get("error").isEmpty()) {
      throw new IllegalStateException(
          "Salesforce login failed: " + params.get("error") + ": " + params.getOrDefault("error_description", ""));
    }
    String code = params.get("code");
    if (code == null || code.isEmpty()) throw new IllegalStateException("Salesforce login callback carried no authorization code");
    return Pkce.redeemAuthorizationCode(
        o.transport == null ? Transport.defaultTransport() : o.transport,
        loginUrl,
        o.consumerKey,
        null,
        redirectUri,
        code,
        verifier);
  }

  private static void respond(HttpExchange exchange, int status, String text) throws IOException {
    byte[] body = text.getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("content-type", "text/plain");
    exchange.sendResponseHeaders(status, body.length == 0 ? -1 : body.length);
    if (body.length > 0) {
      try (OutputStream out = exchange.getResponseBody()) {
        out.write(body);
      }
    }
  }

  private static Map<String, String> query(String raw) {
    Map<String, String> out = new HashMap<>();
    if (raw == null) return out;
    for (String pair : raw.split("&")) {
      int eq = pair.indexOf('=');
      String key = URLDecoder.decode(eq < 0 ? pair : pair.substring(0, eq), StandardCharsets.UTF_8);
      String value = eq < 0 ? "" : URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
      out.putIfAbsent(key, value);
    }
    return out;
  }

  /**
   * Open {@code url} in the user's browser: {@link Desktop#browse} when the
   * platform supports it, else macOS {@code open}, Windows
   * {@code rundll32 url.dll} (not {@code cmd /c start}, which splits the URL at
   * each {@code &}), or {@code xdg-open}.
   */
  private static void openInBrowser(String url) {
    try {
      if (Desktop.isDesktopSupported() && Desktop.getDesktop().isSupported(Desktop.Action.BROWSE)) {
        Desktop.getDesktop().browse(URI.create(url));
        return;
      }
    } catch (IOException | UnsupportedOperationException | SecurityException e) {
      // Fall through to the platform command.
    }
    String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
    String[] command =
        os.contains("mac")
            ? new String[] {"open", url}
            : os.contains("win") ? new String[] {"rundll32", "url.dll,FileProtocolHandler", url} : new String[] {"xdg-open", url};
    try {
      new ProcessBuilder(command).redirectErrorStream(true).start();
    } catch (IOException e) {
      throw new UncheckedIOException("could not open a browser; pass openBrowser and show the URL yourself", e);
    }
  }
}
