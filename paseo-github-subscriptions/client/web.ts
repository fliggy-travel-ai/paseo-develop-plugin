/**
 * 客户端唯一访问浏览器存储的地方。其他客户端文件只用 React Native 原语，不访问浏览器全局对象。
 *
 * 桌面版（Electron）和网页版有 localStorage；手机版没有，这时返回 null，调用方不做依赖设备键的动作。
 */

interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const DEVICE_KEY_NAME = 'paseo-plugin:github-subscriptions:device-key';

function storage(): KeyValueStorage | null {
  try {
    const candidate = (globalThis as { localStorage?: KeyValueStorage }).localStorage;
    return candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

function randomKey(): string {
  const bytes = new Uint8Array(12);
  const crypto = (globalThis as { crypto?: { getRandomValues?(array: Uint8Array): Uint8Array } }).crypto;
  if (crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
  return `dev-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** 本设备的稳定键：第一次调用时生成并保存。没有持久存储时返回 null。 */
export function readDeviceKey(): string | null {
  const store = storage();
  if (!store) return null;
  try {
    const existing = store.getItem(DEVICE_KEY_NAME);
    if (existing && /^[a-z0-9-]{8,80}$/.test(existing)) return existing;
    const created = randomKey();
    store.setItem(DEVICE_KEY_NAME, created);
    return store.getItem(DEVICE_KEY_NAME) === created ? created : null;
  } catch {
    return null;
  }
}
