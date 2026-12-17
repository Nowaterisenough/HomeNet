import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
let workflow = "";
let versionScript = "";
let manifestScript = "";
try {
  workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  versionScript = readFileSync(join(root, "scripts/apply-release-version.mjs"), "utf8");
  manifestScript = readFileSync(join(root, "scripts/generate-updater-manifest.mjs"), "utf8");
} catch {
  console.error("CI workflow checks failed:");
  console.error("- Missing .github/workflows/build.yml or release helper scripts");
  process.exit(1);
}

const requiredSnippets = [
  "name: Build desktop artifacts",
  "tags:",
  "v*",
  "workflow_dispatch:",
  "contents: write",
  "metadata:",
  "name: Prepare release metadata",
  "release_version: ${{ steps.release.outputs.release_version }}",
  "release_tag: ${{ steps.release.outputs.release_tag }}",
  "release_name: ${{ steps.release.outputs.release_name }}",
  "fetch-depth: 0",
  "base_version=",
  "git rev-list --count HEAD",
  "release_version=\"${base_version}.${commit_count}\"",
  "release_tag=\"v${release_version}\"",
  "echo \"release_version=${release_version}\"",
  "release_name=HomeNet ${release_tag}",
  "macos-15",
  "aarch64-apple-darwin",
  "windows-latest",
  "tauri-apps/tauri-action@v1",
  "--bundles app,dmg",
  "--target x86_64-pc-windows-msvc --no-bundle",
  "installerGlob: src-tauri/target/x86_64-pc-windows-msvc/release/HomeNet.exe",
  "updaterGlob: src-tauri/target/x86_64-pc-windows-msvc/release/HomeNet.exe",
  "pnpm tauri signer sign",
  "scripts/test-windows-install.ps1",
  "HomeNet.portable",
  "portableGlob: src-tauri/target/x86_64-pc-windows-msvc/release/HomeNet.exe",
  "portableGlob:",
  "installerGlob:",
  "updaterGlob:",
  "updaterSuffix:",
  "portableMode: zip",
  "needs: metadata",
  "Apply release version",
  "HOMENET_RELEASE_VERSION: ${{ needs.metadata.outputs.release_version }}",
  "node scripts/apply-release-version.mjs",
  "node --test scripts/generate-updater-manifest.test.mjs",
  "Resolve updater signing mode",
  "updater_enabled: ${{ steps.updater.outputs.updater_enabled }}",
  "HOMENET_UPDATER_PUBLIC_KEY: ${{ secrets.HOMENET_UPDATER_PUBLIC_KEY }}",
  "TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}",
  "scripts/rule-actions.test.mjs",
  "scripts/service-health.test.mjs",
  "cargo test --locked --manifest-path src-tauri/Cargo.toml --lib",
  "Build Tauri app for release",
  "TAURI_CONFIG_ARGS:",
  "--config src-tauri/tauri.updater.conf.json",
  "未找到更新签名",
  "release:",
  "if: ${{ github.event_name != 'pull_request' }}",
  "- metadata",
  "- build",
  "actions/download-artifact@v8",
  "python3 tools/release/test_notes.py",
  "python3 tools/release/build_notes.py --tag",
  "--published",
  "name: release-notes",
  "pattern: HomeNet-*",
  "cp release-notes/changelog.json release-assets/changelog.json",
  "node --test scripts/release-notes.test.mjs",
  "Move version tag to this build",
  "git tag -fa \"${{ needs.metadata.outputs.release_tag }}\"",
  "Remove lowercase release assets",
  "select(startswith(\"homenet_\"))",
  "gh release delete-asset",
  "softprops/action-gh-release@v3",
  "tag_name: ${{ needs.metadata.outputs.release_tag }}",
  "target_commitish: ${{ github.sha }}",
  "name: ${{ needs.metadata.outputs.release_name }}",
  "body_path: release-notes/release-notes.md",
  "files: release-assets/*",
  "overwrite_files: true",
  "make_latest: true",
  "HomeNet_${{ needs.metadata.outputs.release_tag }}_${{ matrix.portableSuffix }}",
  "HomeNet_${{ needs.metadata.outputs.release_tag }}_${{ matrix.installerSuffix }}",
  "portableSuffix: macos-arm64-app.zip",
  "installerSuffix: macos-arm64.dmg",
  "updaterSuffix: macos-arm64-app.tar.gz",
  "portableSuffix: windows-x64-portable.zip",
  "installerSuffix: windows-x64-setup.exe",
  "updaterSuffix: windows-x64-setup.exe",
  "artifactName: HomeNet-macos-arm64",
  "artifactName: HomeNet-windows-x64",
  "actions/checkout@v7",
  "actions/upload-artifact@v7",
  "pnpm/action-setup@v6",
  "actions/setup-node@v7",
  "dtolnay/rust-toolchain@stable",
  "pnpm install --frozen-lockfile",
  "name: Verify macOS app bundle",
  "node scripts/verify-macos-bundle.mjs",
  "Generate updater manifest",
  "if: ${{ needs.metadata.outputs.updater_enabled == 'true' }}",
  "HOMENET_RELEASE_TAG: ${{ needs.metadata.outputs.release_tag }}",
  "HOMENET_RELEASE_NOTES_FILE: release-notes/release-notes.md",
  "node scripts/generate-updater-manifest.mjs",
];

const missing = requiredSnippets.filter((snippet) => !workflow.includes(snippet));
const requiredVersionScriptSnippets = [
  "HOMENET_RELEASE_VERSION",
  "/^\\d+\\.\\d+\\.\\d+$/",
  'updateJsonVersion("package.json")',
  'updateJsonVersion("src-tauri/tauri.conf.json")',
  'replaceFile("src-tauri/Cargo.toml"',
  'replaceFile("src-tauri/Cargo.lock"',
  'name = "homenet"',
  "Applied HomeNet release version",
];
const missingVersionScript = requiredVersionScriptSnippets.filter(
  (snippet) => !versionScript.includes(snippet),
);
const requiredManifestScriptSnippets = [
  "buildUpdaterManifest",
  "writeUpdaterManifest",
  "windows-x86_64-nsis",
  "windows-x86_64",
  "darwin-aarch64-app",
  "darwin-aarch64",
  "latest.json",
  "Missing updater signature",
  "GITHUB_REPOSITORY",
  "HOMENET_RELEASE_VERSION",
  "HOMENET_RELEASE_TAG",
];
const missingManifestScript = requiredManifestScriptSnippets.filter(
  (snippet) => !manifestScript.includes(snippet),
);
const forbiddenSnippets = [
  "网络管家",
  "鍔熻兘",
  "淇",
  "鏋勫缓",
  "鏂囨。",
  "缁存姢",
  "鍏朵粬",
  "name: homenet ${{ github.ref_name }}",
  "name: HomeNet ${{ github.ref_name }}",
  "if: ${{ startsWith(github.ref, 'refs/tags/') }}",
  "release_tag=\"v${version}\"",
  "homenet_${{ github.ref_name }}_",
  "artifactName: homenet-",
  "homenet.exe",
  "--bundles nsis",
  "/bundle/nsis/",
  "assetSuffix:",
  "assetMode:",
  "artifactGlob:",
  "windows-x64-portable.exe",
  "updaterTargets:",
  "Import Apple Developer Certificate",
  "Resolve Apple signing identity",
  "APPLE_CERTIFICATE",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_SIGNING_IDENTITY",
  "APPLE_ID",
  "APPLE_PASSWORD",
  "APPLE_TEAM_ID",
  "KEYCHAIN_PASSWORD",
  "security import certificate.p12",
  "xcrun stapler",
  "codesign --verify",
  "spctl -a",
  "Read-UpdaterSignature",
  "Resolve release settings",
  "macos_signing_enabled",
  "Validate updater signing secrets",
  "HOMENET_UPDATER_PUBLIC_KEY secret is required for updater-enabled release builds.",
  "TAURI_SIGNING_PRIVATE_KEY secret is required for updater-enabled release builds.",
  "tauri_config_args",
  "Write-Error \"TAURI_SIGNING_PUBLIC_KEY and TAURI_SIGNING_PRIVATE_KEY must be set together",
  "Write-Error \"Apple signing secrets are partially configured",
  "Write-Warning \"TAURI_SIGNING_PUBLIC_KEY and TAURI_SIGNING_PRIVATE_KEY must be set together",
  "Write-Warning \"Apple signing secrets are partially configured",
];
const forbidden = forbiddenSnippets.filter((snippet) => workflow.includes(snippet));

if (
  missing.length > 0 ||
  missingVersionScript.length > 0 ||
  missingManifestScript.length > 0 ||
  forbidden.length > 0
) {
  console.error("CI workflow checks failed:");
  for (const snippet of missing) {
    console.error(`- Missing ${snippet}`);
  }
  for (const snippet of missingVersionScript) {
    console.error(`- Missing version script ${snippet}`);
  }
  for (const snippet of missingManifestScript) {
    console.error(`- Missing manifest script ${snippet}`);
  }
  for (const snippet of forbidden) {
    console.error(`- Forbidden ${snippet}`);
  }
  process.exit(1);
}

console.log("CI workflow checks passed.");
