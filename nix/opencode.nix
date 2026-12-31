{
  lib,
  stdenvNoCC,
  stdenv,
  callPackage,
  bun,
  nodejs,
  patchelf,
  sysctl,
  makeBinaryWrapper,
  ripgrep,
  wayland,
  zlib,
  installShellFiles,
  versionCheckHook,
  writableTmpDirAsHomeHook,
  node_modules ? callPackage ./node_modules.nix { },
  mcpx ? null,
}:
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "opencode";
  inherit (node_modules) version src;
  inherit node_modules;

  nativeBuildInputs = [
    bun
    nodejs # for patchShebangs node_modules
    installShellFiles
    makeBinaryWrapper
    writableTmpDirAsHomeHook
  ] ++ lib.optional stdenvNoCC.hostPlatform.isLinux patchelf;

  postPatch = ''
    # NOTE: Relax Bun version check to be a warning instead of an error
    substituteInPlace packages/script/src/index.ts \
      --replace-fail 'throw new Error(`This script requires bun@''${expectedBunVersionRange}' \
                     'console.warn(`Warning: This script requires bun@''${expectedBunVersionRange}'
  '';

  configurePhase = ''
    runHook preConfigure

    cp -R ${finalAttrs.node_modules}/. .
    patchShebangs node_modules
    patchShebangs packages/*/node_modules

    runHook postConfigure
  '';

  # Patch prebuilt Linux ELF binaries before buildPhase hashes and embeds them,
  # so child processes do not inherit LD_LIBRARY_PATH from the wrapper.
  postConfigure = lib.optionalString stdenvNoCC.hostPlatform.isLinux ''
    mapfile -d $'\0' -t watchers < <(find node_modules -type f -path '*/@parcel/watcher-linux-*-glibc/watcher.node' -print0)
    if [ "''${#watchers[@]}" -eq 0 ]; then
      echo "error: no @parcel/watcher glibc watcher.node found under node_modules" >&2
      exit 1
    fi
    for addon in "''${watchers[@]}"; do
      echo "patching $addon"
      chmod u+w "$addon"
      patchelf --add-rpath "${lib.makeLibraryPath [ stdenv.cc.cc ]}" "$addon"
      ${lib.optionalString (stdenvNoCC.buildPlatform.canExecute stdenvNoCC.hostPlatform) ''
        bun -e 'require(process.argv[1])' "$PWD/$addon"
      ''}
    done

    # OpenTUI dlopens libwayland-client.so.0 for clipboard images.
    mapfile -d $'\0' -t opentui_libs < <(find node_modules -type f -path '*/@opentui/core-linux-*/libopentui.so' ! -path '*/@opentui/core-linux-*-musl/*' -print0)
    if [ "''${#opentui_libs[@]}" -eq 0 ]; then
      echo "error: no @opentui/core glibc libopentui.so found under node_modules" >&2
      exit 1
    fi
    for so in "''${opentui_libs[@]}"; do
      echo "patching $so"
      chmod u+w "$so"
      patchelf --add-rpath "${lib.makeLibraryPath [ wayland ]}" "$so"
    done

    # Skip missing or statically linked opencode-pty binaries (e.g. static musl).
    while IFS= read -r -d $'\0' bin; do
      if patchelf --print-interpreter "$bin" >/dev/null 2>&1; then
        echo "patching $bin"
        chmod u+w "$bin"
        patchelf \
          --set-interpreter "${stdenv.cc.bintools.dynamicLinker}" \
          --set-rpath "${lib.makeLibraryPath [ stdenv.cc.libc ]}" \
          "$bin"
      fi
    done < <(find node_modules -type f -path '*/@opencode/pty-linux-*-gnu/bin/opencode-pty' -print0)
  '';

  env.OPENCODE_DISABLE_MODELS_FETCH = true;
  env.OPENCODE_VERSION = finalAttrs.version;
  env.OPENCODE_CHANNEL = "prod";
  env.NODE_OPTIONS = "--max-old-space-size=4096";

  buildPhase = ''
    runHook preBuild

    cd ./packages/cli
    # Headless CLI build until a dedicated Nix derivation builds packages/desktop/apps/web.
    bun --bun ./script/build.ts --single --skip-install --skip-ripgrep --skip-web-ui

    runHook postBuild
  '';

  # On a symlinked store (e.g. /nix itself is a symlink into a persistent
  # directory) installPhase fails: gcc canonicalizes the store path through
  # the symlink while linking makeBinaryWrapper's C wrapper, so the
  # cc-wrapper purity check rejects the compiler's own store path as an
  # "impure path ... liblto_plugin.so used in link". Detect exactly that
  # layout — the store directory's canonical form differing from its
  # literal path — and relax the check for the wrapper compile only. On a
  # regular store the two are identical, nothing is exported, and the
  # build is unchanged.
  preInstall = ''
    opencodeStoreDir=$(dirname "$out")
    opencodeCanonicalStoreDir=$(readlink -f "$opencodeStoreDir" || true)
    if [ -n "$opencodeCanonicalStoreDir" ] && [ "$opencodeCanonicalStoreDir" != "$opencodeStoreDir" ]; then
      export NIX_ENFORCE_PURITY=0
    fi
    unset opencodeStoreDir opencodeCanonicalStoreDir
  '';

  installPhase = ''
    runHook preInstall

    install -Dm755 dist/cli-*/bin/opencode $out/bin/opencode

    ${lib.optionalString stdenvNoCC.hostPlatform.isLinux ''
      # onnxruntime-node's binding (embedded in the compiled binary)
      # dlopens libonnxruntime.so.1, which no package in the closure
      # provides: it ships inside onnxruntime-node itself, beside the
      # binding. Ship that one library with the package and put it on
      # the wrapper's loader path (#1727). Fail loudly if the bun
      # isolated-install layout moves it.
      case "$(uname -m)" in
        x86_64) ortArch=x64 ;;
        aarch64) ortArch=arm64 ;;
        *) echo "no onnxruntime-node linux build for $(uname -m)" >&2; exit 1 ;;
      esac
      ortLib=$(echo ${finalAttrs.node_modules}/node_modules/.bun/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/linux/$ortArch/libonnxruntime.so.1)
      if [ ! -f "$ortLib" ]; then
        echo "libonnxruntime.so.1 not found under onnxruntime-node in node_modules (layout changed?)" >&2
        exit 1
      fi
      install -Dm644 "$ortLib" $out/lib/onnxruntime/libonnxruntime.so.1
    ''}

    ${lib.optionalString stdenvNoCC.hostPlatform.isDarwin ''
      # Bun extracts the embedded Node addon into TMPDIR. Its @rpath dependency
      # cannot resolve beside the addon there: ship the locked runtime and let
      # dyld find it through the wrapper, as the Linux branch above already does.
      ortLib=$(echo ${finalAttrs.node_modules}/node_modules/.bun/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/darwin/${
        if stdenvNoCC.hostPlatform.isAarch64 then "arm64" else "x64"
      }/libonnxruntime.1.dylib)
      if [ ! -f "$ortLib" ]; then
        echo "libonnxruntime.1.dylib not found in locked node_modules" >&2
        exit 1
      fi
      install -Dm644 "$ortLib" $out/lib/onnxruntime/libonnxruntime.1.dylib
    ''}

    wrapProgram $out/bin/opencode \
      --set OPENCODE_DISABLE_AUTOUPDATE true \
      --prefix PATH : ${
        lib.makeBinPath (
          [
            ripgrep
          ]
          ++ lib.optional (mcpx != null) mcpx
          # bun runs sysctl to detect if running on rosetta2
          ++ lib.optional stdenvNoCC.hostPlatform.isDarwin sysctl
        )
      } ${lib.optionalString stdenvNoCC.hostPlatform.isLinux ''
        --prefix LD_LIBRARY_PATH : ${
          lib.makeLibraryPath [
            # onnxruntime-node / sharp (native-onnx embeddings, #1727) dlopen
            # libstdc++.so.6 and libz.so.1; the packaged closure must provide them.
            stdenv.cc.cc.lib
            zlib
          ]
        } --prefix LD_LIBRARY_PATH : $out/lib/onnxruntime
      ''} ${lib.optionalString stdenvNoCC.hostPlatform.isDarwin ''
        --prefix DYLD_LIBRARY_PATH : $out/lib/onnxruntime
      ''}

    ${lib.optionalString (mcpx != null) ''
      ln -s ${mcpx}/bin/mcpx $out/bin/mcpx
    ''}

    ln -s opencode $out/bin/opencode2

    runHook postInstall
  '';

  postInstall = lib.optionalString (stdenvNoCC.buildPlatform.canExecute stdenvNoCC.hostPlatform) ''
    # v2 dropped the `completion` subcommand; --completions is the global flag.
    # --completions also accepts sh, which emits the same script as bash.
    # staged to files, substitute below rejects anything that is not a regular file
    $out/bin/opencode --completions bash > opencode.bash
    $out/bin/opencode --completions zsh > _opencode
    $out/bin/opencode --completions fish > opencode.fish

    installShellCompletion --cmd opencode \
      --bash opencode.bash \
      --fish opencode.fish \
      --zsh _opencode

    # OPENCODE_CLI_NAME is a build-time define, so the opencode2 copies are
    # renamed rather than regenerated. --replace-fail is a global literal
    # substitution, so any lowercase opencode that later appears in a
    # description or help text ships as opencode2 in the opencode2 copy.
    substitute opencode.bash opencode2.bash --replace-fail opencode opencode2
    substitute _opencode _opencode2 --replace-fail opencode opencode2
    substitute opencode.fish opencode2.fish --replace-fail opencode opencode2

    installShellCompletion --cmd opencode2 \
      --bash opencode2.bash \
      --fish opencode2.fish \
      --zsh _opencode2
  '';

  nativeInstallCheckInputs = [
    versionCheckHook
    writableTmpDirAsHomeHook
  ];
  doInstallCheck = true;
  postInstallCheck = lib.optionalString stdenvNoCC.hostPlatform.isDarwin ''
    # Reproduce Bun's addon extraction: no sibling dylib in the scratch directory.
    # Testing the addon in node_modules would pass even without our wrapper.
    mkdir -p native-probe
    ortBinding=$(echo ${finalAttrs.node_modules}/node_modules/.bun/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/darwin/${
      if stdenvNoCC.hostPlatform.isAarch64 then "arm64" else "x64"
    }/onnxruntime_binding.node)
    cp "$ortBinding" native-probe/ort.node
    OPENCODE_NATIVE_PROBE="$PWD/native-probe/ort.node" BUN_BE_BUN=1 \
      $out/bin/opencode --eval 'const x = require(process.env.OPENCODE_NATIVE_PROBE); if (typeof x.InferenceSession !== "function") throw new Error("native InferenceSession missing");'
  '';
  versionCheckKeepEnvironment = [
    "HOME"
    "OPENCODE_DISABLE_MODELS_FETCH"
  ];
  versionCheckProgramArg = "--version";

  passthru = {
    env = finalAttrs.env;
  };

  meta = {
    description = "The open source coding agent";
    homepage = "https://opencode.ai";
    license = lib.licenses.mit;
    mainProgram = "opencode";
    inherit (node_modules.meta) platforms;
  };
})
