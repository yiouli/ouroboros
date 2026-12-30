# [BUG] Otari doesn't work great with Codex

I get a variety of errors depending on the provider:
```
Error code: 400 - litellm.UnsupportedParamsError: together_ai does not support parameters: ['reasoning_effort'], for model=deepseek-ai/DeepSeek-V4.1-Flash-1017. To drop these, set `litellm.drop_params=True` or for proxy: `litellm_settings: drop_params: true` . If you want to use these params dynamically send allowed_openai_params=['reasoning_effort'] in your request.No fallback model group foun...
```
```
[deepinfra] 'tool type 'namespace'' is not supported for deepinfra. This provider has no Responses API, so the gateway serves the request as a chat completion.
```
```
Error code: 400 - hosted tool type `web_search` is not supported
```
