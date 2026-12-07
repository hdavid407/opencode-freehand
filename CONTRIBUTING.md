# Contributing

Open an issue to report a bug or propose a feature. Include your OpenCode version, FreeHand revision, OS, model transport and a minimal reproduction. Use synthetic prompts and tool outputs. Remove credentials and personal details from traces.

To submit a change, fork this repository, follow the [quick start](README.md#quick-start), and open a pull request with the behavior you changed and how you verified it.

Run `npm test` for the adapter tests. When changing ACP, provider requests, redaction or host-tool execution, also run the [integration test](README.md#verification-and-performance). It uses loopback services and a scripted model. You can run it without model credentials.
