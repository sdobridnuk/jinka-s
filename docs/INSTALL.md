# Install and recover Jinka S

Jinka S supports Windows x64 and Linux x64. For the npm installation, use Node.js 24 and the public npm registry. Use the directory already configured for global npm executables on your account.

```sh
npm install -g @sdobridnuk/jinka-s
jinka-s --help
jinka-s --build-info
```

The package selects the platform component on installation. On Windows this includes the prebuilt JobHost. Linux deployments can configure the supplied systemd service. A checkout and compiler are required only to build the product from source.

## Portable installation

Download the archive for your platform and the corresponding release manifest. Check the archive's SHA-256 against the approved release manifest before extracting it. Use `Get-FileHash -Algorithm SHA256` in PowerShell or `sha256sum` on Linux. Keep the archive and manifest together.

Extract the archive to a new directory. It contains Node and locked application dependencies for an installation without registry access. Invoke the included launcher with `--build-info` to confirm that the package version and source identity match the manifest.

## State and release channels

Keep the Controller configuration, Registry, Ledger and project data together in your local state directory. Preserve that directory and the release manifest when taking a backup. Keep the prior release available while validating a candidate installation.

To prepare a candidate from a release URL, use `jinka-s release update --url HTTPS_URL --archive-sha256 ARCHIVE_SHA256 --digest PAYLOAD_MANIFEST_SHA256`. Obtain both digests from the approved release and its portable receipt. For an extracted archive, use `jinka-s release update --from DIRECTORY --digest PAYLOAD_MANIFEST_SHA256`.

To recover offline, restore the saved state into a separate directory and use the exact portable release named in its manifest. Verify the restored Registry and Ledger before allowing execution. An existing mission stays pinned to its release. Use the release manager to activate a candidate only after its health checks and the configured authorization succeed.

## Build from source

The exported source includes the locked dependencies, package scripts, public configuration examples and CI workflow. Use `npm ci --ignore-scripts` on a clean checkout before running `npm test`. Distribution auditing uses Python 3. Windows distribution builds also use the system C# compiler for the JobHost.

Provider profiles and tracker access are configured separately. Consult the supplied example configuration before enabling a connector. Add credentials through the connector's documented secret references on your host.
