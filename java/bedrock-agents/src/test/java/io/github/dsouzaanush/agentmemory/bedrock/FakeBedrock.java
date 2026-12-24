// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.bedrock;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import org.reactivestreams.Subscription;
import software.amazon.awssdk.core.async.SdkPublisher;
import software.amazon.awssdk.services.bedrockagentruntime.BedrockAgentRuntimeAsyncClient;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvokeAgentRequest;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvokeAgentResponse;
import software.amazon.awssdk.services.bedrockagentruntime.model.InvokeAgentResponseHandler;
import software.amazon.awssdk.services.bedrockagentruntime.model.ResponseStream;

/** A Bedrock Agent Runtime that streams scripted events, one list per InvokeAgent call, and keeps the requests. */
final class FakeBedrock implements BedrockAgentRuntimeAsyncClient {
  final List<InvokeAgentRequest> requests = new ArrayList<>();
  private final Deque<List<ResponseStream>> script;

  FakeBedrock(List<List<ResponseStream>> turns) {
    script = new ArrayDeque<>(turns);
  }

  @Override
  public CompletableFuture<Void> invokeAgent(InvokeAgentRequest request, InvokeAgentResponseHandler handler) {
    requests.add(request);
    List<ResponseStream> events = script.removeFirst();
    handler.responseReceived(InvokeAgentResponse.builder().sessionId(request.sessionId()).build());
    handler.onEventStream(publisher(events));
    handler.complete();
    return CompletableFuture.completedFuture(null);
  }

  private static SdkPublisher<ResponseStream> publisher(List<ResponseStream> events) {
    return subscriber ->
        subscriber.onSubscribe(
            new Subscription() {
              private int next;
              private long demand;
              private boolean emitting;
              private boolean done;

              @Override
              public void request(long n) {
                demand += n;
                if (emitting) return;
                emitting = true;
                while (demand > 0 && next < events.size()) {
                  demand--;
                  subscriber.onNext(events.get(next++));
                }
                emitting = false;
                if (next == events.size() && !done) {
                  done = true;
                  subscriber.onComplete();
                }
              }

              @Override
              public void cancel() {
                done = true;
              }
            });
  }

  @Override
  public String serviceName() {
    return "bedrock-agent-runtime";
  }

  @Override
  public void close() {}
}
