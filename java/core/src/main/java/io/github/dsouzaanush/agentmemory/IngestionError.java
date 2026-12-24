// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.time.Duration;
import java.util.Optional;

/**
 * The Context Service (or a Salesforce token endpoint) answered a non-2xx status.
 * {@link #retryAfter()} is the response's integer {@code Retry-After} header, when
 * it sent one: the SDK's retries wait that long instead of backing off.
 */
public class IngestionError extends RuntimeException {
  private static final long serialVersionUID = 1L;

  private final int statusCode;
  private final String body;
  private final Duration retryAfter;

  public IngestionError(int statusCode, String body) {
    this(statusCode, body, null);
  }

  public IngestionError(int statusCode, String body, Duration retryAfter) {
    super("Context Service returned " + statusCode + ": " + truncate(body == null ? "" : body, 500));
    this.statusCode = statusCode;
    this.body = body == null ? "" : body;
    this.retryAfter = retryAfter;
  }

  public int statusCode() {
    return statusCode;
  }

  public String body() {
    return body;
  }

  public Optional<Duration> retryAfter() {
    return Optional.ofNullable(retryAfter);
  }

  private static String truncate(String text, int max) {
    return text.length() <= max ? text : text.substring(0, max);
  }
}
