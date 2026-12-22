// Serialized before any vendor libraries or extension modules. Keep this installer
// self-contained: the opaque frame must never borrow the parent's browser storage.
export function installExtensionStorage(w: Window & typeof globalThis) {
    const createStorage = () => {
        const values = new Map<string, string>();
        let bytes = 0;
        const quota = 1_048_576;
        const required = (count: number, expected: number) => {
            if (count < expected) throw new TypeError(`Storage operation requires ${expected} argument(s).`);
        };
        const getItem = function (key: string) {
            required(arguments.length, 1);
            return values.get(`${key}`) ?? null;
        };
        const setItem = function (key: string, value: string) {
            required(arguments.length, 2);
            key = `${key}`; value = `${value}`;
            const previous = values.get(key);
            const nextBytes = bytes + 2 * (key.length + value.length) - (previous === undefined ? 0 : 2 * (key.length + previous.length));
            if (nextBytes > quota || (!values.has(key) && values.size >= 4096)) {
                throw new w.DOMException('Temporary extension storage quota exceeded (1 MiB / 4096 keys).', 'QuotaExceededError');
            }
            values.set(key, value); bytes = nextBytes;
        };
        const removeItem = function (key: string) {
            required(arguments.length, 1);
            key = `${key}`;
            const previous = values.get(key);
            if (previous !== undefined) { bytes -= 2 * (key.length + previous.length); values.delete(key); }
        };
        const prototype = Object.create(w.Storage.prototype, {
            length: { get: () => values.size },
            key: { value: function (index: number) { required(arguments.length, 1); return Array.from(values.keys())[Number(index) >>> 0] ?? null; } },
            getItem: { value: getItem }, setItem: { value: setItem }, removeItem: { value: removeItem },
            clear: { value: () => { values.clear(); bytes = 0; } },
        });
        return new Proxy(Object.create(prototype) as Storage, {
            get: (target, key, receiver) => Reflect.has(target, key) ? Reflect.get(target, key, receiver) : typeof key === 'string' ? getItem(key) ?? undefined : undefined,
            set: (_target, key, value) => { if (typeof key !== 'string') return false; setItem(key, value); return true; },
            deleteProperty: (_target, key) => { if (typeof key === 'string') removeItem(key); return true; },
            has: (target, key) => Reflect.has(target, key) || (typeof key === 'string' && values.has(key)),
            ownKeys: () => Array.from(values.keys()),
            getOwnPropertyDescriptor: (_target, key) => typeof key === 'string' && values.has(key) ? { configurable: true, enumerable: true, writable: true, value: values.get(key) } : undefined,
            defineProperty: (_target, key, descriptor) => {
                if (typeof key !== 'string' || !descriptor.configurable || !descriptor.enumerable || !descriptor.writable || !('value' in descriptor)) return false;
                setItem(key, descriptor.value); return true;
            },
            preventExtensions: () => false,
            setPrototypeOf: () => false,
        });
    };
    // Override the throwing Window getters without reading them, even if a browser
    // happens to permit storage here. Lifetime and isolation are always frame-local.
    const stores = new Set<Storage>();
    for (const name of ['localStorage', 'sessionStorage'] as const) {
        const storage = createStorage();
        stores.add(storage);
        Object.defineProperty(w, name, { configurable: false, enumerable: true, get: () => storage });
    }
    // Native StorageEvent brand-checks storageArea. VueUse explicitly dispatches
    // same-frame events for its supplied store; preserve native event semantics
    // while admitting only these two isolated adapters through that check.
    const NativeStorageEvent = w.StorageEvent;
    w.StorageEvent = class StorageEvent extends NativeStorageEvent {
        constructor(type: string, init: StorageEventInit = {}) {
            const area = init.storageArea;
            const isolated = area != null && stores.has(area);
            super(type, isolated ? { ...init, storageArea: null } : init);
            if (isolated) Object.defineProperty(this, 'storageArea', { enumerable: true, value: area });
        }
    };
}
