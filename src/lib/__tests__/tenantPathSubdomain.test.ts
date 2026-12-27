import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStorefrontSlug } from '../tenantPath';

const originalWindow = (globalThis as typeof globalThis & { window?: unknown }).window;

function setLocation(hostname: string, pathname: string) {
  (globalThis as typeof globalThis & { window?: unknown }).window = {
    location: { hostname, pathname },
  };
}

test('tenant slug resolves from the existing /k/:slug path', () => {
  setLocation('localhost', '/k/kova-house/menu');
  assert.equal(parseStorefrontSlug('/k/kova-house/menu'), 'kova-house');
});

test('tenant slug resolves from an owned BhojanOS subdomain', () => {
  setLocation('kova-house.bhojanos.com', '/');
  assert.equal(parseStorefrontSlug('/'), 'kova-house');
});

test('platform subdomains are not treated as tenant storefronts', () => {
  setLocation('www.bhojanos.com', '/');
  assert.equal(parseStorefrontSlug('/'), '');
  setLocation('api.bhojanos.com', '/');
  assert.equal(parseStorefrontSlug('/'), '');
});

test('unrelated domains are not mapped to a tenant', () => {
  setLocation('kova-house.example.com', '/');
  assert.equal(parseStorefrontSlug('/'), '');
});

test.after(() => {
  if (originalWindow === undefined) {
    delete (globalThis as typeof globalThis & { window?: unknown }).window;
  } else {
    (globalThis as typeof globalThis & { window?: unknown }).window = originalWindow;
  }
});
