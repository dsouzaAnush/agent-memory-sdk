// Copyright (c) 2026, Salesforce, Inc.,
// All rights reserved.
// For full license text, see the LICENSE.txt file

package io.github.dsouzaanush.agentmemory.semantickernel;

import com.microsoft.semantickernel.Kernel;
import com.microsoft.semantickernel.contextvariables.ContextVariable;
import com.microsoft.semantickernel.contextvariables.ContextVariableType;
import com.microsoft.semantickernel.hooks.FunctionInvokedEvent;
import com.microsoft.semantickernel.hooks.FunctionInvokingEvent;
import com.microsoft.semantickernel.hooks.KernelHooks;
import com.microsoft.semantickernel.orchestration.FunctionResult;
import com.microsoft.semantickernel.orchestration.InvocationContext;
import com.microsoft.semantickernel.semanticfunctions.InputVariable;
import com.microsoft.semantickernel.semanticfunctions.KernelArguments;
import com.microsoft.semantickernel.semanticfunctions.KernelFunction;
import com.microsoft.semantickernel.semanticfunctions.KernelFunctionMetadata;
import com.microsoft.semantickernel.semanticfunctions.OutputVariable;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;

/**
 * A memory tool as a kernel function: reads its arguments by name and answers
 * with text. Runs the kernel's function hooks, as method-backed functions do.
 */
final class MemoryFunction extends KernelFunction<String> {
  private final Function<Map<String, Object>, String> body;

  MemoryFunction(String pluginName, String name, String description, List<InputVariable> parameters, Function<Map<String, Object>, String> body) {
    super(new KernelFunctionMetadata<>(pluginName, name, description, parameters, new OutputVariable<>("", String.class)), null);
    this.body = body;
  }

  /** The same tool in another plugin. */
  MemoryFunction inPlugin(String pluginName) {
    return new MemoryFunction(pluginName, getName(), getDescription(), getMetadata().getParameters(), body);
  }

  @Override
  public Mono<FunctionResult<String>> invokeAsync(
      Kernel kernel, KernelArguments arguments, ContextVariableType<String> variableType, InvocationContext invocationContext) {
    return Mono.fromCallable(
            () -> {
              KernelHooks hooks = KernelHooks.merge(kernel == null ? null : kernel.getGlobalKernelHooks(), invocationContext == null ? null : invocationContext.getKernelHooks());
              KernelArguments args = arguments == null ? KernelArguments.builder().build() : arguments;
              FunctionInvokingEvent<String> invoking = hooks.executeHooks(new FunctionInvokingEvent<>(this, args));
              if (invoking != null && invoking.getArguments() != null) args = invoking.getArguments();
              Map<String, Object> input = new LinkedHashMap<>();
              for (Map.Entry<String, ContextVariable<?>> e : args.entrySet()) input.put(e.getKey(), e.getValue() == null ? null : e.getValue().getValue());
              String text = body.apply(input);
              FunctionResult<String> result = new FunctionResult<>(ContextVariable.of(text), text);
              FunctionInvokedEvent<String> invoked = hooks.executeHooks(new FunctionInvokedEvent<>(this, args, result));
              return invoked == null || invoked.getResult() == null ? result : invoked.getResult();
            })
        .subscribeOn(Schedulers.boundedElastic());
  }
}
