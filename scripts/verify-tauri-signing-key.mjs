#!/usr/bin/env node
/**
 * Comprueba que una clave privada de Tauri corresponda a la clave publica
 * configurada en los manifiestos de la app. No imprime ni transmite la clave.
 *
 * Uso:
 *   node scripts/verify-tauri-signing-key.mjs --key C:\ruta\apollo.key
 *   $env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -Raw C:\ruta\apollo.key
 *   node scripts/verify-tauri-signing-key.mjs
 *
 * Si la clave tiene contrasena, definí TAURI_SIGNING_PRIVATE_KEY_PASSWORD
 * en el entorno antes de ejecutar. La contrasena tampoco se imprime.
 *
 * Sale con codigo 0 solo si la firma de prueba valida contra TODAS las
 * configuraciones indicadas. Una clave distinta produce firmas que los
 * clientes existentes rechazan, aunque el build termine "bien".
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CONFIGS = [
  join(root, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'),
  join(root, 'apps', 'desktop', 'src-tauri', 'tauri.staging.conf.json'),
];
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function formatKeyId(bytes) {
  return Buffer.from(bytes).reverse().toString('hex').toUpperCase();
}

function parseArgs(argv) {
  const options = { keyPath: null, configs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--key') {
      options.keyPath = argv[++i];
    } else if (arg === '--config') {
      options.configs.push(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Uso: node scripts/verify-tauri-signing-key.mjs [--key <archivo>] [--config <archivo> ...]',
      );
      process.exit(0);
    } else {
      throw new Error(`Argumento desconocido: ${arg}`);
    }
  }
  return options;
}

function loadKey(options) {
  if (options.keyPath) {
    const raw = readFileSync(resolve(options.keyPath), 'utf8').replace(/^\uFEFF/, '');
    return raw.trimEnd();
  }
  const fromEnv = process.env.TAURI_SIGNING_PRIVATE_KEY;
  if (fromEnv && fromEnv.trim()) {
    return fromEnv.replace(/^\uFEFF/, '').trimEnd();
  }
  throw new Error(
    'Falta la clave: pasá --key <archivo> o definí TAURI_SIGNING_PRIVATE_KEY en el entorno.',
  );
}

function resolveTauriCli() {
  const candidates = [
    process.env.TAURI_CLI,
    join(root, 'apps', 'desktop', 'ui', 'node_modules', '.bin', 'tauri.exe'),
    join(root, 'apps', 'desktop', 'ui', 'node_modules', '.bin', 'tauri'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    'No se encontró el CLI de Tauri. Instalá las dependencias de apps/desktop/ui o definí TAURI_CLI.',
  );
}

function decodePublicKey(configPath) {
  const config = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  const encoded = config?.plugins?.updater?.pubkey;
  if (!encoded) {
    throw new Error(`${configPath}: falta plugins.updater.pubkey`);
  }
  const pubFile = Buffer.from(encoded, 'base64').toString('utf8');
  const comment = pubFile
    .split(/\r?\n/)
    .find((line) => line.startsWith('untrusted comment:'));
  const payload = pubFile.split(/\r?\n/).find((line) => line.startsWith('RW'));
  if (!payload) {
    throw new Error(`${configPath}: la pubkey no tiene el formato de minisign.`);
  }
  const raw = Buffer.from(payload, 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') {
    throw new Error(`${configPath}: pubkey minisign inválida (${raw.length} bytes).`);
  }
  return {
    comment: comment ?? '(sin comentario)',
    keyNumber: raw.subarray(2, 10),
    publicKey: raw.subarray(10),
  };
}

function readSignature(sigPath) {
  // Tauri envuelve el archivo minisign completo en base64 dentro del .sig.
  const encoded = readFileSync(sigPath, 'utf8').trim();
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const payload = decoded
    .split(/\r?\n/)
    .find((line) => /^R[A-Za-z0-9+/=]{50,}$/.test(line));
  if (!payload) {
    throw new Error(`La firma ${sigPath} no tiene el formato de minisign.`);
  }
  const raw = Buffer.from(payload, 'base64');
  if (
    raw.length !== 74 ||
    !['ED', 'Ed'].includes(raw.subarray(0, 2).toString('latin1'))
  ) {
    throw new Error(
      `La firma ${sigPath} tiene un formato inesperado (${raw.length} bytes).`,
    );
  }
  return { keyNumber: raw.subarray(2, 10), signature: raw.subarray(10) };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.configs.length === 0) options.configs.push(...DEFAULT_CONFIGS);

  const key = loadKey(options);
  const tauriCli = resolveTauriCli();
  const workDir = mkdtempSync(join(tmpdir(), 'apollo-signcheck-'));
  const payloadPath = join(workDir, 'payload.bin');
  const sigPath = `${payloadPath}.sig`;

  try {
    writeFileSync(payloadPath, Buffer.from(`apollo-signing-key-check:${Date.now()}`));

    const result = spawnSync(tauriCli, ['signer', 'sign', payloadPath], {
      cwd: root,
      env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: key },
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.status !== 0 || !existsSync(sigPath)) {
      const detail = (result.stderr || result.stdout || '')
        .trim()
        .split(/\r?\n/)
        .slice(-3)
        .join(' ');
      throw new Error(
        `El CLI no pudo firmar. Si la clave tiene contraseña, definí TAURI_SIGNING_PRIVATE_KEY_PASSWORD. ${detail}`,
      );
    }

    const digest = createHash('blake2b512').update(readFileSync(payloadPath)).digest();
    const signature = readSignature(sigPath);
    let failed = false;

    for (const configPath of options.configs) {
      const pub = decodePublicKey(configPath);
      const keyObject = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, pub.publicKey]),
        format: 'der',
        type: 'spki',
      });
      const sameKeyNumber = signature.keyNumber.equals(pub.keyNumber);
      const valid = sameKeyNumber && verify(null, digest, keyObject, signature.signature);
      if (valid) {
        console.log(`OK   ${configPath} (key ID ${formatKeyId(pub.keyNumber)})`);
        console.log(`     ${pub.comment}`);
      } else {
        failed = true;
        console.error(`FALLA ${configPath}`);
        console.error(
          `     key ID de la clave: ${formatKeyId(signature.keyNumber)}; esperada: ${formatKeyId(pub.keyNumber)}`,
        );
        console.error(
          sameKeyNumber
            ? '     El key ID coincide pero la firma no valida: la clave no es la esperada.'
            : '     La clave privada NO es la que corresponde a la pubkey configurada.',
        );
      }
    }

    if (failed) {
      console.error(
        '\nNo configures esta clave como secreto: los clientes rechazarían las actualizaciones.',
      );
      process.exitCode = 1;
    } else {
      console.log(
        '\nLa clave privada corresponde a la pubkey configurada. Es seguro usarla para firmar.',
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
