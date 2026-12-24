// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/**
 * Output of {@link UserContextAuth#redeemCode}: one user's completed sign-in.
 * Persist {@code refreshToken} (encrypted) keyed by {@code (orgId, userId)}.
 */
public record UserLogin(String refreshToken, String userId, String orgId, String instanceUrl) {
  /** Never prints the refresh token. */
  @Override
  public String toString() {
    return "UserLogin[userId=" + userId + ", orgId=" + orgId + ", instanceUrl=" + instanceUrl + "]";
  }
}
