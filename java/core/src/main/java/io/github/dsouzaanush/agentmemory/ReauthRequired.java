// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/**
 * The user's Salesforce grant is gone: they must sign in again. Raised when
 * Salesforce rejects a refresh token or an authorization code
 * ({@code invalid_grant}: expired, revoked, reused, verifier mismatch). Never
 * retried. A backend maps it to "send the browser back through login".
 */
public class ReauthRequired extends RuntimeException {
  private static final long serialVersionUID = 1L;

  private final String error;
  private final String description;

  public ReauthRequired(String error, String description) {
    super("Salesforce sign-in required (" + error + (description == null || description.isEmpty() ? "" : ": " + description) + ")");
    this.error = error;
    this.description = description == null ? "" : description;
  }

  /** The OAuth error code, e.g. {@code invalid_grant}. */
  public String error() {
    return error;
  }

  public String description() {
    return description;
  }
}
