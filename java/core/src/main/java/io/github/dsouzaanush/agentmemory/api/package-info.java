// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

/**
 * Wire models of {@code typescript/spec/openapi.yaml}, the Context Service API the
 * Python and TypeScript SDKs call. Hand-written: the spec has no Java generator in
 * this repository, and {@code SpecConformanceTest} fails when a schema property or
 * an operation the SDK calls is missing here.
 *
 * <p>Requests are sent without null fields. Responses keep fields the spec does
 * not list in {@code additionalProperties}, so nothing the service returns is lost.
 */
package io.github.dsouzaanush.agentmemory.api;
