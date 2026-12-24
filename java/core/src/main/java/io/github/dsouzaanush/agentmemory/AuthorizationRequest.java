// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/**
 * Output of {@link UserContextAuth#authorizationRequest}. Redirect the browser to
 * {@code url}. Keep {@code state} and {@code codeVerifier} server-side for the
 * callback (an encrypted HttpOnly cookie or a session row), never in a URL or
 * script-readable storage.
 */
public record AuthorizationRequest(String url, String state, String codeVerifier, String redirectUri) {
  /** Never prints the verifier or state. */
  @Override
  public String toString() {
    return "AuthorizationRequest[redirectUri=" + redirectUri + "]";
  }
}
