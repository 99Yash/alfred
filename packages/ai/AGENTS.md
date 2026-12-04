# Alfred AI Guidance

`@alfred/ai` owns model construction, model identity, provider configuration, embeddings, and LLM cost attribution.

- Cancel sibling calls after one fails, so billable work does not continue.
- Keep provider-specific behavior inside this package; callers should depend on Alfred's model and metering abstractions.
