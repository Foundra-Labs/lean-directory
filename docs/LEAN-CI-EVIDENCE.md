# Lean CI evidence

Use the toolchain lookup to find a public repository's declared Lean version. Use the pin comparison to see whether two commits have the same root pin files. Use log capture to preserve the original output of a Lake command for review or downstream automation.

## Compare the commits used for CI

In the Lean Directory workbench, enter a public GitHub repository, the commit that CI checked out and the candidate commit. Obtain the tested SHA from `git rev-parse HEAD` in the CI job or the log receipt below. A pull request's head can differ from its workflow's checked-out merge commit. [GitHub workflow event rules](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)

The comparison hashes the exact bytes GitHub returns for root `lean-toolchain` and `lake-manifest.json`. It reports `same` only when both files are present and byte-identical. A known difference in bytes or file presence gives `different`. When neither conclusion is supported, it gives `indeterminate` and shows the available evidence. The read is limited to files of 512 bytes for `lean-toolchain` and 128 KiB for `lake-manifest.json`. Pin equality establishes file equality. CI, compilation, dependency compatibility and proof validity each require their own evidence. [GitHub Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content)

### Repeat the cslib comparison

The cslib maintainers reported a pin bump that left earlier green checks visible on open pull requests, followed by merge-queue build failures. Their repository-specific advisory uses check timing and explicitly notes that a later check can still use an old base. These revisions let you reproduce the byte difference without relying on check timestamps. [Incident and mitigation](https://github.com/cslib-community/cslib-frontier/issues/12139) · [Earlier successful check](https://github.com/cslib-community/cslib-frontier/actions/runs/47712838044/job/146282373154) · [Pin bump PR](https://github.com/cslib-community/cslib-frontier/pull/11819) · [Failing merge-group job](https://github.com/cslib-community/cslib-frontier/actions/runs/47840838822/job/146703963423)

Start `npm run dev --workspace @leansvm/workbench` from this checkout and run the commands below. On a network that requires Node to use a configured HTTP proxy, start `node --use-env-proxy apps/workbench/scripts/dev-server.mjs` with a recent Node 24 instead.

```sh
tested=8688088ac2aaccae4ea4db46bd1edd854e6477f6
candidate=86db49125a312a80d41994b6bba233384a4888dd
curl -fsSG http://127.0.0.1:4321/v1/github/pins \
  --data-urlencode repo=cslib-community/cslib-frontier \
  --data-urlencode "tested=$tested" \
  --data-urlencode "candidate=$candidate" |
  jq -e '.status == "different" and (.files | length == 2) and ([.files[].status] | all(. == "different"))'
```

Verify the fingerprints independently by fetching the immutable files and hashing their bytes.

```sh
source_root=https://raw.githubusercontent.com/cslib-community/cslib-frontier
for revision in "$tested" "$candidate"; do
  for file in lean-toolchain lake-manifest.json; do
    curl -fsS "$source_root/$revision/$file" | shasum -a 256
  done
done
```

| File | Earlier revision SHA-256 | Candidate revision SHA-256 |
| --- | --- | --- |
| `lean-toolchain` | `f11739c25d1640e2b3fda8a98af6d64e97d7b2b1c99840535587a9079b3afee7` | `dd887f346b2068798cec33dc94cd7c82c7c461a4e01f57dcc353f35f8a565c24` |
| `lake-manifest.json` | `90d52d13b4a33c95155e2214d6bed1b34b94d3301553af6414ff63dff5478d83` | `8d5cbac2bf0e7ad89e4aa33912b61ccb7bb3dcae188b9620ce124e268e7f73be` |

## Capture the original Lake logs

Copy `scripts/lean-ci.mjs` into your CI project, install Node 24 and the project's Lean toolchain, and run from the Lake package directory. Choose a new output directory for each invocation. The capture command runs one `lake build` or `lake test`, relays its output to the job log and writes separate byte-for-byte `stdout.log` and `stderr.log` files. `receipt.json` records the command's result, Git HEAD at startup, fingerprints of the working directory's pin files before and after the command, and log sizes and hashes. The wrapper propagates Lake's exit status. Use a clean checkout when the receipt will serve as evidence about a commit.

```sh
node scripts/lean-ci.mjs capture build --out lean-build-logs
node scripts/lean-ci.mjs verify lean-build-logs
```

In a GitHub Actions workflow, upload the capture directory with a step that runs after a failure. Set up Lean and Node earlier in the job. Artifact readers can run `verify` locally with the same script, independently of Lake and GitHub. Verification establishes that the log bytes match the supplied receipt. Treat both files and the receipt as evidence from the producing workflow. Logs can include anything your build prints, so choose artifact visibility appropriate to the job.

```yaml
- name: Build with log capture
  run: node scripts/lean-ci.mjs capture build --out lean-build-logs
- name: Upload the original Lean build logs
  if: ${{ always() }}
  uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4
  with:
    name: lean-build-${{ github.run_attempt }}
    path: lean-build-logs
    if-no-files-found: error
```

The `lean-update` maintainer requested access to original `lake build` and `lake test` output for downstream steps. The report explains how a second run can produce different diagnostics and adds CI work. The capture script gives maintainers explicit files from the command it runs. [Upstream request](https://github.com/leanprover/lean-action/issues/165)

Run the offline regression tests with `node --test scripts/test/lean-ci.test.mjs`. With Lean 4.36.0 on your path, run `LEAN_CI_REAL_LAKE=1 node --test scripts/test/lean-ci.test.mjs` to repeat a successful Lake build and test and verify the original diagnostics from a deliberately failing proof.

## Existing tools reviewed

- `lean-action` runs Lean build, test and lint steps and exposes their status outputs. `lean-update` can propose and test dependency updates. [lean-action](https://github.com/leanprover/lean-action#output-parameters) · [lean-update](https://github.com/leanprover-community/lean-update)
- `paranoid-lake-update` previews Lake dependency updates, compares manifests and publishes reports. Reservoir indexes and builds GitHub-hosted Lean packages. [paranoid-lake-update](https://github.com/leanprover-community/paranoid-lake-update) · [Reservoir inclusion criteria](https://github.com/leanprover/reservoir/blob/4a58a5f4f853a099bfb838e8ccaf96317fff5f5f/site/pages/inclusion-criteria.vue#L8-L35)
