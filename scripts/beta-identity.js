import { createHash } from 'node:crypto';

// Public SPKI only. This pins the unpacked HTTPS beta's Chrome ID across paths.
// The ID is public metadata. Only the invite and session token authenticate users.
export const betaManifestKey = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtNIylYBj1YLyy0o6cF5qZ7ldyfqiJXG0w0dgLfmgBSYqPtyS0okTHWyBa/h4Y9pWCn/OqnpxhGYUnOwAxbDjA3yNIGNYo7f1ITlq3uwRUtXiOZV90AMGXm1O/TBFtuaPLBPmazRJCr1o34IjBa2Ag11VSjpatlZcl3zOMGCd4jGef0n5W6kWpC6ZG1pIJlldn8f+i6ZOgPfnfNgqCPHrAkiHswF4wpB6PdyNQJk4h3tsnVwi3YIxcnKkkYZCfBHL5QuLHMVtchz26UhkgypODHuV4A4W/KO8enjpfV+2ETbeHDF0z2F54Kg4VfMwSxw6cBgrB2Fe09iWoT6DEutytQIDAQAB';
export const betaExtensionId = createHash('sha256').update(Buffer.from(betaManifestKey, 'base64'))
  .digest('hex').slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
export const betaExtensionOrigin = 'chrome-extension://' + betaExtensionId;
