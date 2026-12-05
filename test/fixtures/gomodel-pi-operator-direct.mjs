// The operator fixture supplies this model through settings.json alone.
// The rollback observer consumes the launch probe before a model request.
export default function registerFixtureDirect(pi) {
  pi.registerProvider("fixture-direct", {
    baseUrl: "https://192.0.2.1/v1",
    api: "openai-completions",
    apiKey: "disposable-placeholder",
    models: [{ id: "saved-direct", name: "Saved remote model", input: ["text"], contextWindow: 8192, maxTokens: 512 }],
  });
}
