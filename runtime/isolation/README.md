# Autonomous work and Mac verification

From the project timeline select a Chat Completions model, enter a build request and choose **Run autonomously**. Choose whether to include PRD.md, choose a check, then authorize the run once. Keep the daemon running. Each project can have one active coordinator. Opening a different project leaves the job running. The Mac app and daemon share the same operations.

## Scope

This is a bounded new-source workflow. It can generate up to six text files under a new directory. It does not read arbitrary project files, apply patches to an existing repo, publish, sign, merge, or approve work. The planner receives the objective and optional PRD. The selected provider receives generated code and verification feedback. The RAW stays on the Mac. The source-only mode stops with behavior unverified.

Each worker has a numbered work item, a session and an assigned file. The coordinator validates paths, runs workers in dependency order, sends verification errors back to the responsible worker and checks the entire result again. The offline fallback assigns an unnamed finding to the first worker. Limits include three planning attempts, two generation attempts per dispatch, two repairs per worker and 40 minutes per run. The run stops on cancellation or an exhausted budget. A daemon restart flags interrupted work for inspection. An interrupted call may still consume provider resources.

## Verification

- **Offline** uses an existing project Verify.sh, copied separately from generated code and mounted read-only. The paperaero:local container runs it from the read-only generated tree with networking disabled. The script defines what a successful exit proves. Use an independent check that exercises behavior.
- **Mac RAW viewer** requires the public Nikon iss030e122639.NEF fixture with the pinned digest, Xcode at the standard path, and screen capture permission for paper-viewer. The verifier requires Sources/Preview.swift, Sources/main.swift and Tests/main.swift. It builds optimized Swift executables without reading a project manifest. It checks independent fixtures, orientations and captured child-window pixels. The three ordinary launches, bundled sample and portrait case are functional evidence. Launch timing includes the probe and sandbox. Finder cold start, Windows and Linux require separate measurements.

Mac verification uses sandbox-exec and shares the host kernel and selected display services. It is experimental. The compiler can read toolchains and write in a private scratch directory. Generated programs run in a separate read-only workspace with network access denied. Launching an exported binary directly loses these restrictions. Each process admits one native check at a time with at least 3 GiB free disk. There is no kernel memory budget.

## Inspect a run

Choose its ticket and open the run folder in Finder. Under PAPER_HOME/coordination/<session> the objective and plan sit alongside source, input hashes and per-attempt verification logs. Failed checks remain visible. The operator must review the evidence before delivery. Use a fresh run for a retry after a terminal block.

For validation, build the web app and daemon, run cargo test --locked, then run python3 tests/coordination.py and node web/route-check.cjs. The integration tests use throwaway profiles, a loopback provider, Apple Container and Chrome.

Repairs use at most four exact textual replacements on the assigned file. All matches are resolved against the same saved input. Missing, ambiguous, overlapping or oversized changes are rejected together. A valid edit is written atomically, the prior revision is retained and the verifier runs again. The Mac verifier checks the implementation with independent fixtures before considering generated tests.

## Next tests before broader use

1. **Permissions.** Move general builds to disposable Mac workers. Test cancellation of full process trees, disk and memory exhaustion, and cleanup after a forced crash. Require separate approval for signing, device access and publication.
2. **Reasoning cost.** Record time to first edit, repeated reads, output per verified change and context resets. Replay an unchanged task with the same entry points across models before comparing efficiency.
3. **Capability discovery.** Generate the prompt, help output and dispatcher from one typed recipe. Test every advertised action against real permissions. Give a blocked session a concrete missing capability and a scoped resume action.
4. **Verification.** Distinguish app failure, denied capture and hidden windows. Test a deliberately wrong image and a missing window. Add a reference desktop runner that measures actual visible pixels from a Finder open under controlled cache conditions. Keep the 250 ms decision open until measured. Windows and Linux require separate desktop trials.
