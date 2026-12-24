// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory;

import io.github.dsouzaanush.agentmemory.api.OwnerType;

/**
 * The auths an adapter call takes: {@link UserContextAuth} (a signed-in employee;
 * the owner is {@code userId()}), or {@link ContextAuth} / {@link ApiKeyAuth}
 * (a backend acting for one end user; the owner is {@code xid()}). Each
 * discovers the Context Service URL during its token exchange.
 */
public sealed interface PerCallAuth extends TokenProvider permits ExchangeAuth, ApiKeyAuth {
  /** The Context Service base URL the exchange discovered. */
  String getBaseUrl();

  /** The leg-1 core token and org instance URL. Same cache and refresh as {@link #getToken()}. */
  CoreCredentials getCoreCreds();

  /** The registered agent id, sent to a360 as {@code aid}. */
  String aid();

  /** The owner type adapters default to with this auth. */
  OwnerType defaultOwnerType();
}
