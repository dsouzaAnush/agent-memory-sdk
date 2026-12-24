// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.math.BigInteger;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.Predicate;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * The fixed retry policy of {@code agentic_context._retry}: 3 retries of
 * 408/429/5xx-gateway statuses and transport failures, with full-jitter
 * exponential backoff capped at 30 s, or the server's {@code Retry-After}. Not
 * configurable, as in the Python SDK.
 */
public final class Retry {
  /** Retries after the first attempt. */
  public static final int MAX_RETRIES = 3;

  static final Set<Integer> RETRYABLE_CODES = Set.of(408, 429, 500, 502, 503, 504);
  private static final double BACKOFF_BASE_S = 1.0;
  private static final double BACKOFF_MAX_S = 30.0;

  private Retry() {}

  /** True for a retryable status, and for any failure to get an answer (I/O error, timeout). */
  public static boolean isRetryable(Throwable error) {
    if (error instanceof IngestionError e) return RETRYABLE_CODES.contains(e.statusCode());
    return error instanceof IOException || error instanceof HttpTimeoutException || error instanceof UncheckedIOException;
  }

  /** True when a pack read failed because the pack is gone (404 / 410). */
  public static boolean isPackRemoved(Throwable error) {
    return error instanceof IngestionError e && (e.statusCode() == 404 || e.statusCode() == 410);
  }

  /** The full-jitter window for {@code attempt}: {@code min(1 s * 2^attempt, 30 s)}. */
  public static double backoffWindowSeconds(int attempt) {
    return Math.min(BACKOFF_BASE_S * Math.pow(2, attempt), BACKOFF_MAX_S);
  }

  /** Uniform in {@code [0, backoffWindowSeconds(attempt)]}. */
  public static Duration backoff(int attempt) {
    double seconds = ThreadLocalRandom.current().nextDouble() * backoffWindowSeconds(attempt);
    return Duration.ofNanos((long) (seconds * 1e9));
  }

  /** The server's {@code Retry-After} (capped at 30 s) when the error carries one, else {@link #backoff}. */
  public static Duration delay(int attempt, Throwable error) {
    if (error instanceof IngestionError e && e.retryAfter().isPresent()) {
      Duration cap = Duration.ofSeconds((long) BACKOFF_MAX_S);
      Duration wanted = e.retryAfter().get();
      return wanted.compareTo(cap) > 0 ? cap : wanted;
    }
    return backoff(attempt);
  }

  /** What Python's {@code int()} accepts once stripped: a sign, digits, single underscores between them. */
  private static final Pattern PY_INT = Pattern.compile("[+-]?\\d+(_\\d+)*");

  /**
   * Parse an integer {@code Retry-After} header into non-negative seconds, as
   * Python's {@code int(value.strip())} reads it; null for anything else
   * (including the HTTP-date form, which Python ignores too).
   */
  static Duration parseRetryAfter(String value) {
    if (value == null) return null;
    String text = PyJson.strip(value);
    if (!PY_INT.matcher(text).matches()) return null;
    BigInteger seconds = new BigInteger(text.replace("_", ""));
    if (seconds.signum() < 0) return Duration.ZERO;
    return Duration.ofSeconds(seconds.min(BigInteger.valueOf(Long.MAX_VALUE / 1_000_000_000L)).longValue());
  }

  /**
   * Run {@code call} with the shared policy: up to {@link #MAX_RETRIES} retries
   * of failures {@code retryable} accepts, waiting {@link #delay} between them.
   */
  static <T> T call(Supplier<T> call, Predicate<RuntimeException> retryable) {
    for (int attempt = 0; ; attempt++) {
      try {
        return call.get();
      } catch (RuntimeException e) {
        if (!retryable.test(e) || attempt >= MAX_RETRIES) throw e;
        sleep(delay(attempt, e));
      }
    }
  }

  static void sleep(Duration delay) {
    try {
      Thread.sleep(delay.toMillis(), (int) (delay.toNanos() % 1_000_000));
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException("interrupted while waiting to retry", e);
    }
  }
}
