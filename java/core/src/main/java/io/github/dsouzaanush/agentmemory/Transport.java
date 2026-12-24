// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import java.io.IOException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

/**
 * Sends one HTTP request. Every SDK call goes through one, so a test or a proxy
 * setup can swap it (the TypeScript SDK's {@code fetch} option). The default
 * never follows redirects: a 307 would replay credentials or a bearer token to
 * another host.
 */
@FunctionalInterface
public interface Transport {
  HttpResponse<String> send(HttpRequest request) throws IOException, InterruptedException;

  /** A shared {@link HttpClient} that never follows redirects. */
  static Transport defaultTransport() {
    return Default.INSTANCE;
  }

  /** Holder for the default transport's client, built on first use. */
  final class Default implements Transport {
    static final Default INSTANCE = new Default();
    private final HttpClient client =
        HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NEVER)
            .connectTimeout(Duration.ofSeconds(10))
            .build();

    private Default() {}

    @Override
    public HttpResponse<String> send(HttpRequest request) throws IOException, InterruptedException {
      return client.send(request, HttpResponse.BodyHandlers.ofString());
    }
  }
}
