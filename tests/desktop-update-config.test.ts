import { describe, expect, test } from 'bun:test'
import { updateConfig } from '../apps/desktop/scripts/update-config'

const packet = Buffer.concat([Buffer.from('Ed'), Buffer.alloc(40)])
const publicKey = Buffer.from(`untrusted comment: synthetic test public key\n${packet.toString('base64')}\n`).toString(
  'base64',
)
describe('desktop update configuration', () => {
  test('absence disables updates without invented endpoints', () => {
    expect(updateConfig(undefined)).toEqual({ endpoint: '', publicKey: '' })
  })
  test('uses local trusted HTTPS endpoint and public key', () => {
    expect(updateConfig({ endpoint: 'https://updates.example.test/latest.json', publicKey })).toEqual({
      endpoint: 'https://updates.example.test/latest.json',
      publicKey,
    })
  })
  test('rejects partial configuration, insecure transport, credentials and private keys', () => {
    for (const value of [
      null,
      {},
      { endpoint: 'https://updates.example.test/' },
      ...[
        'http://updates.example.test/',
        'file:///update.exe',
        'https://user@updates.example.test/',
        'https://updates.example.test/?token=secret',
        'https://updates.example.test/#x',
      ].map(endpoint => ({ endpoint, publicKey })),
      { endpoint: 'https://updates.example.test/', publicKey: Buffer.from('private key').toString('base64') },
    ])
      expect(() => updateConfig(value)).toThrow()
  })
})
