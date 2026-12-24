// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.StringJoiner;

/** The OAuth and secret-server calls the auth classes make. */
final class Http {
  static final Duration AUTH_TIMEOUT = Duration.ofSeconds(30);

  private Http() {}

  /** Send, turning an I/O failure into {@link UncheckedIOException} (retryable) and keeping the interrupt. */
  static HttpResponse<String> send(Transport transport, HttpRequest request) {
    try {
      return transport.send(request);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new UncheckedIOException(new InterruptedIOException("interrupted"));
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  static boolean ok(HttpResponse<?> response) {
    return response.statusCode() >= 200 && response.statusCode() < 300;
  }

  static IngestionError statusError(HttpResponse<String> response) {
    return new IngestionError(
        response.statusCode(),
        response.body(),
        Retry.parseRetryAfter(response.headers().firstValue("Retry-After").orElse(null)));
  }

  static String form(Map<String, String> fields) {
    StringJoiner out = new StringJoiner("&");
    fields.forEach((k, v) -> out.add(encode(k) + "=" + encode(v)));
    return out.toString();
  }

  static String encode(String value) {
    return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
  }

  /** POST a form and parse the JSON answer; a non-2xx status is an {@link IngestionError}. */
  static Map<String, Object> postForm(Transport transport, String url, Map<String, String> fields) {
    HttpRequest request =
        HttpRequest.newBuilder(URI.create(url))
            .timeout(AUTH_TIMEOUT)
            .header("content-type", "application/x-www-form-urlencoded")
            .header("accept", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(form(fields)))
            .build();
    HttpResponse<String> response = send(transport, request);
    if (!ok(response)) throw statusError(response);
    Map<String, Object> body = Json.objectOrNull(response.body());
    if (body == null) throw new IllegalStateException("OAuth endpoint answered a body that is not a JSON object");
    return body;
  }
}
