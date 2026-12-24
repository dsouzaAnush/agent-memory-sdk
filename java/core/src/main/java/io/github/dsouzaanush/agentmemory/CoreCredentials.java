// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

/**
 * Leg 1 of the token exchange: a Salesforce core access token and the org
 * instance URL it is valid on ({@code https://{host}}, allowlisted to
 * {@code *.salesforce.com}). For APIs on the org itself (Agent Configuration,
 * Data Cloud query) that do not accept the Beacon token.
 */
public record CoreCredentials(String accessToken, String instanceUrl) {
  /** Never prints the token. */
  @Override
  public String toString() {
    return "CoreCredentials[accessToken=<redacted>, instanceUrl=" + instanceUrl + "]";
  }
}
