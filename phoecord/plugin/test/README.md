Local logic test with a mocked host (no PhoeCord needed):

    cd phoecord/plugin
    npm run build
    npx jco transpile plugin.wasm -o /tmp/tr --map 'phoecord:plugin/host@1.0.0=./host.mjs' --no-typescript
    cp test/host.mjs test/run.mjs /tmp/tr/ && node /tmp/tr/run.mjs
