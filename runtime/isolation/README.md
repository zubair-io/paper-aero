# Isolated Mac M0 trial

This experimental recipe runs inside the native Paper Aero engine. It requires a running engine, the standard Xcode installation, a compatible endpoint reporting usage, and screen capture access for the signed viewer probe. The regular desktop interface does not yet expose enrollment.

Create a dedicated project with the unchanged PRD and the public Nikon iss030e122639.NEF fixture. Save a one-stage manager plan with this exact sandbox check.

```sh
test -s Sources/main.swift && test -s Sources/Preview.swift && test -s Tests/main.swift
```

On the native stdio transport send a start request with project id, endpoint, task and a goal containing the returned managerVersion, identical stages, review=true, isolatedM0=true and confirm=true. These flags authorize only this fixed recipe. The project cannot have additional mounts. The bridge denies manual host execution and delegation. The older maple-m0 recipe retains its explicit approval flow.

The agent supplies Sources/Preview.swift, Sources/main.swift and Tests/main.swift. The shared file exposes TIFFPreviewLocator.extract(from:) returning a value with jpeg data, plus applyEXIFOrientation(_:orientation:) on CGImage. Each main is compiled with the shared source under optimization. Tests run in a read-only folder with the fixture. The app accepts the NEF path or opens the bundled fixture. Core Graphics works here. Core Image rendering may be unavailable.

Rust supplies the compilation arguments, independent checks, bundle structure, fixture hash, reference pixels and launch protocol. The viewer probe captures only the child window. An offscreen match verifies rendered content. Cold launch remains unverified. Evidence lives under the engine profile's verification directory by session and attempt. The supervisor can return up to three rounds of findings. Review is still required before acceptance.

## Boundaries

This uses macOS process sandboxing through sandbox-exec. It shares the host kernel and selected display services. It is experimental and unsuitable for hostile inputs or arbitrary build systems. Running an exported binary directly loses these restrictions. The compiler can read system toolchains and write to a private scratch directory. Generated programs cannot write there. Keep the profile outside any project. Never grant fallback shell access when isolation fails.

The supervisor samples memory pressure and available disk before model calls and verification. It queues one native verification at a time per process, requests up to 16,384 tokens per turn and checks 120,000 reported output tokens, an hour elapsed, and 3 GiB disk headroom. These are admission checks. They do not impose kernel memory limits or ensure the provider honors the requested cap.

## Next tests before broader use

1. **Permissions.** Move general builds to disposable Mac workers. Test cancellation of full process trees, disk and memory exhaustion, and cleanup after a forced crash. Require separate approval for signing, device access and publication.
2. **Reasoning cost.** Record time to first edit, repeated reads, output per verified change and context resets. Replay an unchanged task with the same entry points across models before comparing efficiency.
3. **Capability discovery.** Generate the prompt, help output and dispatcher from one typed recipe. Test every advertised action against real permissions. Give a blocked session a concrete missing capability and a scoped resume action.
4. **Verification.** Distinguish app failure, denied capture and hidden windows. Test a deliberately wrong image and a missing window. Add a reference desktop runner that measures actual visible pixels from a Finder open under controlled cache conditions. Keep the 250 ms decision open until measured. Windows and Linux require separate desktop trials.
