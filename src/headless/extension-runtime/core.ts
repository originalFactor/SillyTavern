import type { Moment } from 'moment';

// Serialized into the opaque-origin frame. Keep dependencies inside this function.
// Semantics follow STOriginal/public/lib/eventemitter.js and scripts/{utils,popup,i18n}.js.
export function installExtensionRuntime(w: any, host: any, events: Record<string, string>, locale: string) {
    const { unsupported, clean, diagnostic } = host;
  type Handler = (...args: any[]) => unknown;
  class EventEmitter {
      events: Record<string, Handler[]> = Object.create(null);
      autoFireLastArgs = new Map<string, any[]>();
      autoFireAfterEmit: Set<string>;
      constructor(autoFireAfterEmit: string[] = []) { this.autoFireAfterEmit = new Set(autoFireAfterEmit); }
      on(event: string, listener: Handler) {
          if (event === undefined) return;
          (this.events[event] ??= []).push(listener);
          if (this.autoFireAfterEmit.has(event) && this.autoFireLastArgs.has(event)) listener.apply(this, this.autoFireLastArgs.get(event)!);
      }
      removeListener(event: string, listener: Handler) {
          const list = this.events[event]; const index = list?.indexOf(listener) ?? -1;
          if (index >= 0) list.splice(index, 1);
      }
      off(event: string, listener: Handler) { this.removeListener(event, listener); }
      once(event: string, listener: Handler) {
          const emitter = this;
          this.on(event, function once(this: EventEmitter, ...args: any[]) { emitter.removeListener(event, once); listener.apply(this, args); });
      }
      makeFirst(event: string, listener: Handler) { this.removeListener(event, listener); (this.events[event] ??= []).unshift(listener); this.replay(event, listener); }
      makeLast(event: string, listener: Handler) { this.removeListener(event, listener); this.on(event, listener); }
      private replay(event: string, listener: Handler) { if (this.autoFireAfterEmit.has(event) && this.autoFireLastArgs.has(event)) listener.apply(this, this.autoFireLastArgs.get(event)!); }
      async emit(event: string, ...args: any[]) {
          for (const listener of [...(this.events[event] ?? [])]) {
              try { await listener.apply(this, args); } catch (error) { diagnostic(error); }
          }
          if (this.autoFireAfterEmit.has(event)) this.autoFireLastArgs.set(event, args);
      }
      emitAndWait(event: string, ...args: any[]) {
          for (const listener of [...(this.events[event] ?? [])]) {
              try { listener.apply(this, args); } catch (error) { diagnostic(error); }
          }
          if (this.autoFireAfterEmit.has(event)) this.autoFireLastArgs.set(event, args);
      }
  }
  const eventSource = new EventEmitter([events.APP_READY, events.APP_INITIALIZED]);
  const debounceMap = new WeakMap<Handler, ReturnType<typeof setTimeout>>();
  function debounce(this: unknown, func: Handler, timeout = 300) {
      let timer: ReturnType<typeof setTimeout>;
      const fn = (...args: any[]) => {
          clearTimeout(timer);
          timer = setTimeout(() => { func.apply(this, args); }, timeout);
          debounceMap.set(func, timer);
          debounceMap.set(fn, timer);
      };
      return fn;
  }
  function debounceAsync(this: unknown, func: Handler, timeout = 300) {
      let timer: ReturnType<typeof setTimeout>;
      let promise: Promise<unknown> | null;
      let resolve: (value: unknown) => void;
      return (...args: any[]) => {
          clearTimeout(timer);
          if (!promise) promise = new Promise(resolver => { resolve = resolver; });
          timer = setTimeout(() => {
              resolve(func.apply(this, args));
              promise = null;
          }, timeout);
          return promise;
      };
  }
  function throttle(this: unknown, func: Handler, limit = 300) {
      let lastCall: number | undefined;
      return (...args: any[]) => {
          const now = Date.now();
          if (!lastCall || now - lastCall >= limit) {
              lastCall = now;
              func.apply(this, args);
          }
      };
  }
  function debouncedThrottle(func: Handler, limit = 300) {
      let last: number | undefined, deferTimer: ReturnType<typeof setTimeout>;
      const db = debounce(func);
      // Source deliberately has both the standard debounce and a limit timer.
      // Its immediate branch does not cancel a pending debounced invocation.
      return function (this: unknown, ...args: any[]) {
          const now = Date.now();
          if (!last || now < last + limit) {
              clearTimeout(deferTimer);
              db.apply(this, args);
              deferTimer = setTimeout(function (this: unknown) {
                  last = now;
                  func.apply(this, args);
              }, limit);
          } else {
              last = now;
              func.apply(this, args);
          }
      };
  }
  let uuidBytes: Uint8Array | undefined;
  const dateCache = new Map<string | number | Date | null | undefined, Moment>();
  // Source utils.js timestamp parsing. Keep legacy persisted formats and UTC suffixes.
  const parseTimestamp = (timestamp: string | number | Date | null | undefined): string | undefined => {
      if (!timestamp) return;
      if (timestamp instanceof Date) return timestamp.toISOString();
      if (typeof timestamp === 'number' || /^\d+$/.test(timestamp)) {
          const value = Number(timestamp);
          if (!Number.isFinite(value) || value < 0) return;
          return new Date(value).toISOString();
      }
      if (w.moment(timestamp, w.moment.ISO_8601, true).isValid()) return timestamp;
      const meridiem = timestamp.match(/(\w+)\s(\d{1,2}),\s(\d{4})\s(\d{1,2}):(\d{1,2})(am|pm)/i);
      if (meridiem) {
          const [, month, day, year, hour, minute, period] = meridiem;
          const monthNumber = w.moment().month(month).format('MM');
          const hour24 = period.toLowerCase() === 'pm' ? Number(hour) % 12 + 12 : Number(hour) % 12;
          return `${year}-${monthNumber}-${day.padStart(2, '0')}T${String(hour24).padStart(2, '0')}:${minute.padStart(2, '0')}:00`;
      }
      const humanized = timestamp.match(/(\d{4})-(\d{1,2})-(\d{1,2})@(\d{1,2})h(\d{1,2})m(\d{1,2})s(\d{1,3})ms/)
          ?? timestamp.match(/(\d{4})-(\d{1,2})-(\d{1,2})@(\d{1,2})h(\d{1,2})m(\d{1,2})s/)
          ?? timestamp.match(/(\d{4})-(\d{1,2})-(\d{1,2}) @(\d{1,2})h (\d{1,2})m (\d{1,2})s (\d{1,3})ms/);
      if (humanized) {
          const [, year, month, day, hour, minute, second, milliseconds] = humanized;
          return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${minute.padStart(2, '0')}:${second.padStart(2, '0')}${milliseconds === undefined ? '' : `.${milliseconds.padStart(3, '0')}`}Z`;
      }
  };
  const faInventories = new Map<string, readonly (readonly string[])[]>();
  let faStylesInstalled = false;
  const faFiles = (): Record<string, string> => {
      const files = host.getFontAwesome?.();
      if (!files) return unsupported('showFontAwesomePicker (default icon inventory is not packaged)');
      return files as Record<string, string>;
  };
  const faInventory = (name: string): readonly (readonly string[])[] => {
      const cached = faInventories.get(name);
      if (cached) return cached;
      const files = faFiles();
      if (!Object.hasOwn(files, name)) return unsupported(`fetchFaFile (Font Awesome file is not packaged: ${name})`);
      // The immutable source stylesheet has flat content rules. Match those rules
      // only, preserving CSSOM selector/alias order without requiring a browser CSSOM.
      const icons: readonly string[][] = Array.from(files[name].matchAll(/([^{}]+)\{([^{}]*)\}/g))
          .filter(rule => /(?:^|;)\s*content\s*:/.test(rule[2]))
          .map(rule => rule[1].trim().split(/,\s*/).map(selector => selector.replace(/:(before|after)\b/g, '::$1').split('::')[0].slice(1)));
      const frozen = Object.freeze(icons.map(aliases => Object.freeze(aliases)));
      faInventories.set(name, frozen);
      return frozen;
  };
  const installFaStyles = () => {
      if (faStylesInstalled) return;
      const files = faFiles();
      if (!files['fontawesome.min.css'] || !files['solid.min.css']) throw Error('Packaged Font Awesome styles are unavailable.');
      const style = w.document.createElement('style');
      style.textContent = files['fontawesome.min.css'] + '\n' + files['solid.min.css'] + `
          .faPicker { display: grid; grid-template-columns: repeat(auto-fill, minmax(2.5em, 1fr)); gap: .4em; min-width: min(24em, 70vw); }
          .faPicker > button { min-height: 2.5em; font-size: 1.25em; }
          .faPicker > [hidden] { display: none; }
          .faQuery { box-sizing: border-box; width: 100%; margin-bottom: .75em; }
      `;
      w.document.head.append(style);
      faStylesInstalled = true;
  };
  if (host.getFontAwesome?.()) installFaStyles();
  const downloadDocument = host.downloadsEnabled === true ? w.document : undefined;
  const downloadParent = host.downloadsEnabled === true ? w.parent : undefined;
  let downloadsRetired = false;
  if (host.downloadsEnabled === true) {
      const retire = () => { downloadsRetired = true; };
      w.addEventListener('pagehide', retire, { once: true });
      w.addEventListener('freeze', retire, { once: true });
  }
  const assertDownloadOwner = () => {
      if (host.downloadsEnabled !== true) return unsupported('download (sandbox downloads require explicit downloads approval)');
      if (downloadsRetired || w.document !== downloadDocument || downloadDocument.defaultView !== w || !w.parent || w.parent !== downloadParent) throw Error('Source download owner was stopped or replaced. Do not replay downloads.');
  };
  let flashDocument: Document | undefined;
  let flashParent: any;
  const flashCleanups = new Set<() => void>();
  let flashRetired = false, flashStyle: HTMLStyleElement | undefined;
  const flashOwnerActive = () => !flashRetired && !!flashDocument && w.document === flashDocument && flashDocument.defaultView === w && w.parent === flashParent;
  const retireFlashes = () => {
      flashRetired = true;
      for (const cleanup of flashCleanups) cleanup();
  };
  if (typeof w.addEventListener === 'function') {
      w.addEventListener('pagehide', retireFlashes, { once: true });
      w.addEventListener('freeze', retireFlashes, { once: true });
  }
  const getMediaDurationFromDataURL = (kind: 'video' | 'audio', dataUrl: string): Promise<number> => new Promise((resolve, reject) => {
      if (typeof dataUrl !== 'string' || !/^(?:data|blob):/i.test(dataUrl)) { reject(new Error(`Only local data/blob ${kind} is available in the extension host.`)); return; }
      const media: HTMLMediaElement = w.document.createElement(kind);
      let settled = false;
      const release = () => {
          media.onloadedmetadata = null;
          media.onerror = null;
          // Decoder teardown is best effort and must not replace the observed result.
          try { media.removeAttribute('src'); } catch {}
          try { media.load(); } catch {}
      };
      const settle = (loaded: boolean, error?: unknown) => {
          if (settled) return;
          settled = true;
          if (loaded) resolve(media.duration);
          else reject(error);
          release();
      };
      media.onloadedmetadata = () => settle(true);
      media.onerror = () => settle(false, new Error(`Failed to load ${kind}`));
      try { media.src = dataUrl; } catch (error) { settle(false, error); }
  });
  function postProcessAttachmentText(text: string, collapse = true): string {
      text = text.replace(/\r/g, '').replace(/\t/g, ' ').replace(/\u00A0/g, ' ');
      text = collapse ? text.replace(/\n+/g, '\n').split('\n').map(line => line.trim()).filter(Boolean).join('\n')
          : text.replace(/\n{4,}/g, '\n\n\n\n').split('\n').map(line => /^\s+$/.test(line) ? '' : line).join('\n');
      return text.replace(/ {2,}/g, ' ').trim();
  }
  async function getReadableText(document: Document, textSelector = 'body'): Promise<string> {
      if (typeof w.isProbablyReaderable !== 'function' || typeof w.Readability !== 'function') return unsupported('getReadableText (bundled Readability is required)');
      if (w.isProbablyReaderable(document)) {
          const article = new w.Readability(document).parse();
          if (article) return postProcessAttachmentText(article.textContent, false);
      }
      return postProcessAttachmentText(Array.from(document.querySelectorAll(textSelector)).map(element => element.textContent).join('\n'));
  }
  const utils = {
      getReadableText,
      async extractTextFromHTML(blob: Blob, textSelector = 'body') {
          const html = await blob.text();
          return getReadableText(new w.DOMParser().parseFromString(w.DOMPurify.sanitize(html), 'text/html'), textSelector);
      },
      async extractTextFromMarkdown(blob: Blob) { return postProcessAttachmentText(await blob.text(), false); },
      flashHighlight(element: any, timespan = 2000) {
          if (flashRetired) return unsupported('flashHighlight (owning browser document is not active)');
          if (!flashDocument) { flashDocument = w.document; flashParent = w.parent; }
          if (!flashOwnerActive()) return unsupported('flashHighlight (owning browser document is not active)');
          if (typeof element?.jquery !== 'string' || typeof w.jQuery !== 'function' || !(element instanceof w.jQuery)) throw Error('flashHighlight requires a realm jQuery collection.');
          element.each((_index: number, node: HTMLElement) => {
              if (!(node instanceof w.HTMLElement) || node.ownerDocument !== flashDocument) throw Error('flashHighlight requires elements from the owning browser document.');
          });
          if (!flashStyle?.isConnected) {
              flashStyle = flashDocument!.createElement('style');
              flashStyle.textContent = '@keyframes flash{0%,50%,100%{opacity:1}25%,75%{opacity:.2}}.flash.animated{animation-name:flash;animation-duration:var(--animation-duration,3s)!important;animation-fill-mode:both!important;box-shadow:inset 0 0 5px var(--SmartThemeQuoteColor)}';
              flashDocument!.head.append(flashStyle);
          }
          element.addClass('flash animated');
          element.css('--animation-duration', '2000ms');
          const cleanup = () => {
              w.clearInterval(interval);
              w.clearTimeout(timeout);
              element.removeClass('flash animated');
              element.css('--animation-duration', '');
              flashCleanups.delete(cleanup);
          };
          const interval = w.setInterval(() => {
              if (!flashOwnerActive()) { cleanup(); return; }
              element.removeClass('flash animated');
              void element[0].offsetWidth;
              element.addClass('flash animated');
          }, 2000);
          const timeout = w.setTimeout(cleanup, timespan);
          flashCleanups.add(cleanup);
      },
      copyText(text: string) {
          if (w.navigator?.clipboard) return w.navigator.clipboard.writeText(text);
          const document: Document | undefined = w.document;
          if (!document || document.defaultView !== w) return unsupported('copyText (browser document is not bound)');
          const parent = document.querySelector('dialog[open]:last-of-type') ?? document.body;
          const input = document.createElement('textarea');
          input.value = text;
          parent.appendChild(input);
          try {
              input.focus();
              input.select();
              if (!document.execCommand('copy')) throw Error('Browser denied clipboard copying.');
          } finally { input.remove(); }
      },
      timestampToMoment(timestamp?: string | number | Date | null): Moment {
          const cached = dateCache.get(timestamp);
          if (cached) return cached;
          if (typeof w.moment !== 'function') return unsupported('timestampToMoment (browser Moment library is unavailable)');
          const iso8601 = parseTimestamp(timestamp);
          const value: Moment = iso8601 ? w.moment(iso8601).locale(locale) : w.moment.invalid();
          // A realm cannot retain an unbounded cache through repeated public utility calls.
          if (dateCache.size >= 4096) dateCache.delete(dateCache.keys().next().value);
          dateCache.set(timestamp, value);
          return value;
      },
      regexFromString(input: string) {
          try {
              const match = input.match(/(\/?)(.+)\1([a-z]*)/i)!;
              if (match[3] && !/^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/.test(match[3])) return RegExp(input);
              return new RegExp(match[2], match[3]);
          } catch { return undefined; }
      },
      delay: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
      debounce, debounceAsync,
      cancelDebounce(func: Handler) { clearTimeout(debounceMap.get(func)); debounceMap.delete(func); },
      throttle, debouncedThrottle,
      uuidv4: () => {
          if (typeof w.crypto.randomUUID === 'function') return w.crypto.randomUUID();
          const bytes = w.crypto.getRandomValues(uuidBytes ??= new Uint8Array(16));
          bytes[6] = (bytes[6] & 15) | 64;
          bytes[8] = (bytes[8] & 63) | 128;
          const hex = '0123456789abcdef';
          let value = '';
          for (let index = 0; index < 16; index++) {
              if (index === 4 || index === 6 || index === 8 || index === 10) value += '-';
              value += hex[bytes[index] >>> 4] + hex[bytes[index] & 15];
          }
          return value;
      },
      isTrueBoolean: (value?: string) => ['true', '1', 'on'].includes(value?.trim().toLowerCase() ?? ''),
      isFalseBoolean: (value?: string) => ['false', '0', 'off'].includes(value?.trim().toLowerCase() ?? ''),
      isOdd: (n: number) => n % 2 !== 0,
      countOccurrences(string: string, character: string) {
          let count = 0;
          for (let i = 0; i < string.length; i++) if (string.substring(i, i + character.length) === character) count++;
          return count;
      },
      async getSanitizedFilename(fileName: unknown) {
      // The upstream helper calls files/sanitize-filename. Mirror that route's
      // String conversion and sanitize-filename rules locally, without legacy HTTP.
          const input = String(fileName);
          if (!input) throw Error('A filename is required.');
          const reserved = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;
          const trimEnd = (value: string) => {
              let end = value.length;
              while (end > 0 && (value[end - 1] === '.' || value[end - 1] === ' ')) end--;
              return value.slice(0, end);
          };
          const value = trimEnd(input.replace(/[/?<>\\:*|"\u0000-\u001f\u0080-\u009f]/g, '').replace(/^\.+$/, '').replace(reserved, ''));
          let bytes = 0, length = 0;
          for (const segment of value) {
              const point = segment.codePointAt(0)!;
              const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
              if (bytes + size > 255) break;
              bytes += size; length += segment.length;
          }
          return trimEnd(value.slice(0, length)).replace(reserved, '');
      },
      getCharaFilename(_chid: string | number | null = null, { manualAvatarKey = null }: { manualAvatarKey?: string | null } = {}) {
          if (manualAvatarKey == null) return unsupported('getCharaFilename (character catalog/selection is not bound; pass manualAvatarKey)');
          return manualAvatarKey.replace(/\.[^/.]+$/, '');
      },
      download(content: BlobPart, fileName: string, contentType: string) {
          assertDownloadOwner();
          const file = new w.Blob([content], { type: contentType });
          assertDownloadOwner();
          const anchor = downloadDocument.createElement('a');
          anchor.href = w.URL.createObjectURL(file);
          try {
              anchor.download = fileName;
              assertDownloadOwner();
              anchor.click();
          } finally { w.URL.revokeObjectURL(anchor.href); }
      },
      async fetchFaFile(name: string): Promise<string[][]> {
          return faInventory(name).map(aliases => [...aliases]);
      },
      async fetchFa(): Promise<string[][]> {
          return utils.fetchFaFile('fontawesome.min.css');
      },
      async showFontAwesomePicker(customList: string[][] | null = null): Promise<string | null> {
          if (customList != null && (!Array.isArray(customList) || customList.length > 4096 || Array.from(customList).some(aliases => !Array.isArray(aliases) || !aliases.length || aliases.length > 32 || Array.from(aliases).some(name => typeof name !== 'string' || name.length > 128 || !/^fa-[a-z0-9-]+$/.test(name))))) throw Error('Invalid or oversized Font Awesome icon list.');
          // Snapshot caller-owned custom lists before any asynchronous work.
          const icons = customList == null ? faInventory('fontawesome.min.css') : customList.map(aliases => [...aliases]);
          if (customList == null && !icons.length) throw Error('Packaged Font Awesome default icon inventory is empty.');
          if (customList == null || host.getFontAwesome?.()) installFaStyles();
          const dom = w.document.createElement('div'); dom.className = 'faPicker-container';
          const query = w.document.createElement('input'); query.type = 'search'; query.className = 'faQuery'; query.placeholder = 'Filter icons'; query.autofocus = true;
          const grid = w.document.createElement('div'); grid.className = 'faPicker';
          dom.append(query, grid);
          let value = '';
          const picker = new Popup(dom, POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true, okButton: 'No Icon', cancelButton: 'Cancel' });
          const options = icons.map(aliases => {
              const option = w.document.createElement('button'); option.type = 'button';
              option.className = `menu_button fa-solid ${aliases[0]}`; option.title = aliases.map(name => name.slice(3)).join(', ');
              option.setAttribute('aria-label', option.title);
              option.dataset.result = String(POPUP_RESULT.AFFIRMATIVE);
              option.addEventListener('click', () => { value = aliases[0]; void picker.completeAffirmative().catch(diagnostic); });
              grid.append(option); return option;
          });
          query.addEventListener('input', () => {
              const text = query.value.toLowerCase();
              for (let i = 0; i < icons.length; i++) options[i].hidden = !icons[i].some(alias => alias.includes(text));
          });
          await picker.show();
          return picker.result === POPUP_RESULT.AFFIRMATIVE ? value : null;
      },
      clamp: (value: number, min: number, max: number) => Math.min(Math.max(value, min), max),
      escapeRegex: (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      escapeHtml: (text: string) => String(text ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[char]!),
      sanitizeSelector: (text: string, replacement = '_') => text.replace(/[^a-zA-Z0-9_-]/g, replacement),
      onlyUnique: (value: unknown, index: number, array: unknown[]) => array.indexOf(value) === index,
      removeFromArray(array: unknown[], item: unknown) { const index = array.indexOf(item); if (index >= 0) array.splice(index, 1); return index >= 0; },
      isDataURL: (value: string) => typeof value === 'string' && /^data:([a-z]+\/[a-z0-9-+.]+(;[a-z-]+=[a-z0-9-]+)*;?)?(base64)?,([a-z0-9!$&',()*+;=\-_%.~:@/?#]+)?$/i.test(value),
      getFileText: (file: Blob) => file.text(),
      getFileBuffer: (file: Blob) => file.arrayBuffer(),
      getBase64Async: (file: Blob) => new Promise((resolve, reject) => { const reader = new w.FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsDataURL(file); }),
      getImageSizeFromDataURL: (dataUrl: string) => new Promise<{ width: number; height: number }>((resolve, reject) => {
          if (!dataUrl.startsWith('data:') && !dataUrl.startsWith('blob:')) { reject(new Error('Only local data/blob images are available in the extension host.')); return; }
          const image = new w.Image();
          image.onload = () => resolve({ width: image.width, height: image.height });
          image.onerror = () => reject(new Error('Failed to load image'));
          image.src = dataUrl;
      }),
      getVideoDurationFromDataURL: (dataUrl: string) => getMediaDurationFromDataURL('video', dataUrl),
      getAudioDurationFromDataURL: (dataUrl: string) => getMediaDurationFromDataURL('audio', dataUrl),
      calculateThumbnailSize(width: number, height: number, maxWidth: number | null, maxHeight: number | null): { thumbnailWidth: number; thumbnailHeight: number } {
          const aspectRatio = width / height;
          let thumbnailWidth = maxWidth, thumbnailHeight = maxHeight;
          if (maxWidth === null) { thumbnailWidth = width; maxWidth = width; }
          if (maxHeight === null) { thumbnailHeight = height; maxHeight = height; }
          if (width <= maxWidth && height <= maxHeight) { thumbnailWidth = width; thumbnailHeight = height; }
          else if (width > height) thumbnailHeight = maxWidth / aspectRatio;
          else thumbnailWidth = maxHeight * aspectRatio;
          return { thumbnailWidth: Math.round(thumbnailWidth!), thumbnailHeight: Math.round(thumbnailHeight!) };
      },
      async createThumbnail(dataUrl: string, maxWidth: number | null = null, maxHeight: number | null = null, type = 'image/jpeg'): Promise<string> {
          if (!dataUrl.includes('data:')) dataUrl = `data:image/jpeg;base64,${dataUrl}`;
          if (!dataUrl.startsWith('data:')) throw Error('Only local data images are available for thumbnails in the extension host.');
          const image = new w.Image();
          await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error('Failed to load the image.')); image.src = dataUrl; });
          const { thumbnailWidth, thumbnailHeight } = utils.calculateThumbnailSize(image.width, image.height, maxWidth, maxHeight);
          const canvas = w.document.createElement('canvas'); canvas.width = thumbnailWidth; canvas.height = thumbnailHeight;
          const ctx = canvas.getContext('2d'); if (!ctx) throw Error('Image conversion is unavailable.');
          ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
          ctx.fillStyle = 'white'; ctx.fillRect(0, 0, thumbnailWidth, thumbnailHeight);
          ctx.drawImage(image, 0, 0, thumbnailWidth, thumbnailHeight);
          return canvas.toDataURL(type);
      },
      supportedImageMimeTypes: Object.freeze(['image/jpeg', 'image/png', 'image/bmp', 'image/tiff', 'image/gif', 'image/apng', 'image/webp', 'image/avif']),
      async ensureImageFormatSupported(file: File): Promise<File> {
          if (utils.supportedImageMimeTypes.includes(file.type) || !file.type.startsWith('image/')) return file;
          return utils.convertImageFile(file, 'image/png');
      },
      async convertImageFile(file: File, type = 'image/png'): Promise<File> {
          const url = w.URL.createObjectURL(file);
          try {
              const image = new w.Image();
              await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error('Failed to load image')); image.src = url; });
              const canvas = w.document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
              const ctx = canvas.getContext('2d'); if (!ctx) throw Error('Image conversion is unavailable.');
              ctx.fillStyle = 'white'; ctx.fillRect(0, 0, image.width, image.height);
              ctx.drawImage(image, 0, 0);
              const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob: Blob | null) => blob ? resolve(blob) : reject(new Error('Failed to convert image')), type));
              return new w.File([blob], file.name, { type });
          } finally { w.URL.revokeObjectURL(url); }
      },
      async waitUntilCondition(condition: () => boolean, timeout = 1000, interval = 100, { rejectOnTimeout = true } = {}) {
          return new Promise<void | Error>((resolve, reject) => {
              const timeoutId = setTimeout(() => { clearInterval(intervalId); const error = Error('Timed out waiting for condition to be true'); if (rejectOnTimeout) reject(error); else resolve(error); }, timeout);
              const intervalId = setInterval(() => { if (condition()) { clearTimeout(timeoutId); clearInterval(intervalId); resolve(); } }, interval);
          });
      },
      getStringHash(str: string, seed = 0) {
          if (typeof str !== 'string') return 0;
          let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
          for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
          h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
          h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
          return 4294967296 * (2097151 & h2) + (h1 >>> 0);
      },
      Stopwatch: class {
          interval: number; lastAction: number;
          constructor(interval: number) {
              if (isNaN(interval) || !isFinite(interval) || interval <= 0) {
                  console.warn('Invalid interval for Stopwatch, setting to 1');
                  interval = 1;
              }
              this.interval = interval;
              this.lastAction = Date.now();
          }
          async tick(action: () => unknown) { if (Date.now() - this.lastAction < this.interval) return; await action(); this.lastAction = Date.now(); }
      },
  };
  locale = locale.toLowerCase();
  const localeData = new Map<string, Record<string, string>>();
  const translate = (text: string, key = text) => localeData.get(locale)?.[key] ?? text;
  const t = (text: TemplateStringsArray | string, ...values: any[]) => {
      if (typeof text === 'string') return translate(text);
      const key = text.reduce((result, part, i) => result + part + (i < values.length ? `\u0024{${i}}` : ''), '');
      return translate(key).replace(/\$\{(\d+)\}/g, (_, index) => String(values[Number(index)]));
  };
  const applyLocale = (root = w.document) => {
      const element = typeof root === 'string' ? w.document.createElement('div') : root;
      if (typeof root === 'string') element.innerHTML = clean(root);
      for (const node of element.querySelectorAll('[data-i18n]')) {
          for (const key of node.getAttribute('data-i18n').split(';')) {
              const attr = key.match(/^\[([^\]]+)\](.*)$/);
              if (attr && ['title', 'placeholder', 'aria-label'].includes(attr[1])) node.setAttribute(attr[1], translate(node.getAttribute(attr[1]) ?? '', attr[2]));
              else if (!attr) node.textContent = translate(node.textContent ?? '', key);
          }
      }
      return typeof root === 'string' ? element.innerHTML : undefined;
  };
  const i18n = { t, translate, getCurrentLocale: () => locale, addLocaleData(language: string, data: Record<string, string>) {
      if (language !== locale) return;
      localeData.set(language, { ...data, ...localeData.get(language) });
  }, applyLocale };
  const POPUP_TYPE = Object.freeze({ TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 });
  const POPUP_RESULT = Object.freeze({ AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`CUSTOM${i + 1}`, 1001 + i])) });
  let popupStylesInstalled = false;
  class Popup {
      dlg = w.document.createElement('dialog');
      content = w.document.createElement('div');
      mainInput = w.document.createElement('textarea');
      cropWrap = w.document.createElement('div');
      cropImage = w.document.createElement('img');
      cropData?: Record<string, number | boolean>;
      result: number | null | undefined;
      value: unknown;
      inputResults?: Map<string, string | boolean>;
      onOpen: any; onClosing: any; onClose: any;
      defaultResult: number | null;
      lastFocus?: HTMLElement;
      private defaultButton?: HTMLButtonElement;
      private closingPrevented = false;
      private lastEscapePress = 0;
      private forceClosePending = false;
      private forceCloseConfirm?: Popup;
      private inputs = new Map<string, any>();
      private closing = false;
      private finish?: (value: unknown) => void;
      private shown?: Promise<unknown>;
      constructor(content: any, public type: number, inputValue = '', public options: any = {}) {
          if (type === POPUP_TYPE.CROP) {
              if (typeof w.jQuery?.fn?.cropper !== 'function') unsupported('Popup.CROP (Cropper is not bundled)');
              host.getCropWantResize();
          }
          if (!popupStylesInstalled) {
              const style = w.document.createElement('style');
              style.textContent = `
                  .popup {
                      position: fixed; inset: 0; margin: auto; box-sizing: border-box;
                      width: 500px; max-width: calc(100dvw - 2em); max-height: calc(100dvh - 2em);
                      padding: 4px 14px; border: 1px solid var(--SmartThemeBorderColor, GrayText);
                      border-radius: 10px; background: var(--SmartThemeBlurTintColor, Canvas);
                      color: var(--SmartThemeBodyColor, CanvasText); font: inherit; text-align: center;
                  }
                  .popup > .popup-content { margin-top: 10px; padding: 0 8px; min-height: 0; overflow: auto; }
                  .popup::backdrop { background-color: var(--black30a, rgb(0 0 0 / .3)); }
                  .popup-controls { display: flex; justify-content: center; gap: 20px; margin-top: 10px; }
                  .popup.large_dialogue_popup {
                      box-sizing: border-box;
                      height: 90dvh;
                      max-width: 90dvw;
                  }
                  .popup.wide_dialogue_popup {
                      box-sizing: border-box;
                      min-width: min(var(--sheldWidth, 50dvw), 90dvw);
                      max-width: 90dvw;
                  }
                  .popup.wider_dialogue_popup {
                      box-sizing: border-box;
                      min-width: min(750px, 90dvw);
                      max-width: 90dvw;
                  }
                  .popup.transparent_dialogue_popup {
                      background-color: transparent;
                      box-shadow: none;
                      border: none;
                  }
                  .popup.transparent_dialogue_popup:focus-visible { outline: none; }
                  .popup[open]:is(.horizontal_scrolling_dialogue_popup, .vertical_scrolling_dialogue_popup) {
                      display: flex;
                      flex-direction: column;
                      box-sizing: border-box;
                      max-height: calc(100dvh - 2em);
                      overflow: hidden;
                  }
                  .popup:is(.horizontal_scrolling_dialogue_popup, .vertical_scrolling_dialogue_popup) > .popup-content {
                      flex: 1 1 auto;
                      min-height: 0;
                      min-width: 0;
                      overflow: hidden;
                  }
                  .popup:is(.horizontal_scrolling_dialogue_popup, .vertical_scrolling_dialogue_popup) > :not(.popup-content) { flex-shrink: 0; }
                  .popup.horizontal_scrolling_dialogue_popup > .popup-content { overflow-x: auto; }
                  .popup.vertical_scrolling_dialogue_popup > .popup-content { overflow-y: auto; }
                  .popup.left_aligned_dialogue_popup > .popup-content { text-align: start; }
                  .popup-crop-wrap { width: min(640px, 70dvw); max-width: 100%; height: min(480px, 65dvh); }
                  .popup-crop-image { display: block; max-width: 100%; }
              `;
              w.document.head.append(style);
              popupStylesInstalled = true;
          }
          this.onOpen = options.onOpen; this.onClosing = options.onClosing; this.onClose = options.onClose;
          this.defaultResult = options.defaultResult === undefined ? POPUP_RESULT.AFFIRMATIVE : options.defaultResult;
          this.dlg.classList.add('popup');
          for (const [option, className] of Object.entries({
              large: 'large_dialogue_popup', wide: 'wide_dialogue_popup', wider: 'wider_dialogue_popup',
              transparent: 'transparent_dialogue_popup', allowHorizontalScrolling: 'horizontal_scrolling_dialogue_popup',
              allowVerticalScrolling: 'vertical_scrolling_dialogue_popup', leftAlign: 'left_aligned_dialogue_popup',
          })) if (options[option]) this.dlg.classList.add(className);
          this.content.classList.add('popup-content');
          this.mainInput.classList.add('popup-input', 'result-control');
          this.mainInput.rows = options.rows ?? 1;
          if (options.tooltip) {
              const target = type === POPUP_TYPE.INPUT ? this.mainInput : this.content;
              target.title = options.tooltip;
              if (!target.dataset.i18n) target.dataset.i18n = `[title]${options.tooltip}`;
          }
          if (typeof content === 'string') this.content.innerHTML = clean(content);
          else if (content?.jquery) this.content.append(...content.toArray());
          else if (content instanceof w.Node) this.content.append(content);
          this.dlg.append(this.content);
          this.cropWrap.classList.add('popup-crop-wrap');
          this.cropImage.classList.add('popup-crop-image');
          if (type === POPUP_TYPE.CROP) {
              this.cropImage.src = options.cropImage;
              this.cropWrap.append(this.cropImage); this.dlg.append(this.cropWrap);
          }
          if (type === POPUP_TYPE.INPUT) { this.mainInput.value = inputValue; this.mainInput.placeholder = options.placeholder ?? ''; this.dlg.append(this.mainInput); }
          for (const input of options.customInputs ?? []) {
              if (typeof input.id !== 'string' || !input.id || this.inputs.has(input.id)) throw Error('Invalid or duplicate popup input ID.');
              const inputType = input.type ?? 'checkbox';
              if (!['checkbox', 'text', 'textarea', 'number'].includes(inputType)) unsupported(`Popup input type: ${inputType}`);
              const label = w.document.createElement('label'); label.textContent = input.label ?? '';
              const control = w.document.createElement(inputType === 'textarea' ? 'textarea' : 'input');
              control.id = input.id;
              if (inputType !== 'textarea') control.type = inputType;
              if (inputType !== 'checkbox') control.classList.add('result-control');
              control.value = String(input.defaultState ?? ''); control.checked = Boolean(input.defaultState ?? false);
              control.disabled = Boolean(input.disabled); control.placeholder = input.tooltip ?? ''; control.title = input.tooltip ?? '';
              if (input.autoFocus) { control.setAttribute('autofocus', ''); control.tabIndex = 0; }
              if (inputType === 'textarea') control.rows = input.rows ?? 1;
              if (inputType === 'number') for (const key of ['min', 'max', 'step']) if (input[key] != null) control[key] = String(input[key]);
              label.append(control); this.dlg.append(label); this.inputs.set(input.id, control);
          }
          // Keep native buttons together outside the scrollable content area.
          const scrolling = options.allowHorizontalScrolling || options.allowVerticalScrolling;
          const buttonControls = scrolling ? w.document.createElement('div') : this.dlg;
          if (scrolling) { buttonControls.classList.add('popup-controls'); this.dlg.append(buttonControls); }
          const button = (label: string, result: number | null | undefined, spec: any = {}) => {
              const el = w.document.createElement('button'); el.type = 'button'; el.textContent = label; el.title = spec.tooltip ?? '';
              el.classList.add('result-control'); el.tabIndex = 0;
              el.dataset.result = String(result);
              if (!this.defaultButton && result === this.defaultResult) { this.defaultButton = el; el.classList.add('menu_button_default'); }
              if (spec.classes) el.classList.add(...(Array.isArray(spec.classes) ? spec.classes : [spec.classes]));
              if (spec.icon) { const icon = w.document.createElement('i'); icon.className = `fa-solid ${spec.icon}`; el.prepend(icon); }
              if (typeof spec.action === 'function') el.addEventListener('click', spec.action);
              buttonControls.append(el);
          };
          const customButtons = (options.customButtons ?? []).map((spec: any, index: number) => typeof spec === 'string' ? { text: spec, result: index + 2 } : spec);
          for (const spec of customButtons.filter((spec: any) => !spec.appendAtEnd)) button(spec.text, spec.result, spec);
          if (type !== POPUP_TYPE.DISPLAY && options.okButton !== false) button(typeof options.okButton === 'string' ? options.okButton : type === POPUP_TYPE.CROP ? 'Crop' : 'OK', 1);
          const cancelByDefault = type === POPUP_TYPE.CONFIRM || type === POPUP_TYPE.INPUT || type === POPUP_TYPE.DISPLAY || type === POPUP_TYPE.CROP;
          const showCancel = cancelByDefault ? options.cancelButton !== false : options.cancelButton;
          if (showCancel) button(typeof options.cancelButton === 'string' ? options.cancelButton : 'Cancel', type === POPUP_TYPE.DISPLAY ? null : 0);
          for (const spec of customButtons.filter((spec: any) => spec.appendAtEnd)) button(spec.text, spec.result, spec);
          this.setAutoFocus({ applyAutoFocus: true });
          this.dlg.addEventListener('focusin', (event: Event) => {
              if (event.target instanceof w.HTMLElement && event.target !== this.dlg) {
                  // The target was checked against the supplied browser realm's element constructor.
                  const control = event.target as HTMLElement;
                  this.lastFocus = control;
              }
          });
          // Bind each existing result control once, independently of custom click actions.
          for (const control of this.dlg.querySelectorAll('[data-result]')) {
              if (!(control instanceof w.HTMLElement) || control.dataset.result === String(undefined)) continue;
              const result = control.dataset.result === String(null) ? null : Number(control.dataset.result);
              if (result !== null && Number.isNaN(result)) throw Error(`Invalid result control. Result must be a number. ${control.dataset.result}`);
              control.addEventListener(control.dataset.resultEvent || 'click', () => { void this.complete(result).catch(diagnostic); });
          }
          this.dlg.addEventListener('cancel', (event: Event) => {
              event.preventDefault(); event.stopPropagation();
              if (options.allowEscapeClose === false) {
                  this.closingPrevented = true;
                  const now = Date.now(), elapsed = now - this.lastEscapePress;
                  this.lastEscapePress = now;
                  if (elapsed < 500 && !this.forceClosePending) {
                      this.forceClosePending = true;
                      w.requestAnimationFrame(() => { void this.confirmForceClose().catch(diagnostic); });
                  }
                  return;
              }
              void this.complete(null).catch(diagnostic);
          });
          this.dlg.addEventListener('close', (event: Event) => {
              if (!this.closingPrevented || this.closing || !this.finish) return;
              event.preventDefault(); event.stopPropagation(); this.dlg.showModal();
              if (this.lastFocus) this.lastFocus.focus(); else this.setAutoFocus();
          });
          this.dlg.addEventListener('keydown', (event: KeyboardEvent) => {
              if (event.key !== 'Enter') return;
              const active = w.document.activeElement;
              if (active?.closest('.popup') !== this.dlg || !active.closest('.result-control')) return;
              if (event.altKey || event.shiftKey) {
                  // Unlike the source's div buttons, native buttons otherwise synthesize a click.
                  if (active.closest('button')) event.preventDefault();
                  return;
              }
              const textInput = active.closest('textarea, input[type="text"]');
              if (textInput && (host.shouldSendOnEnter?.() !== true || (!event.ctrlKey && this.mainInput.rows > 1))) return;
              const selectedResult = active.getAttribute('data-result');
              if (selectedResult === String(undefined)) return;
              const result = Number(selectedResult ?? this.defaultResult);
              if (Number.isNaN(result)) return;
              event.preventDefault(); event.stopPropagation();
              void this.complete(result).catch(diagnostic);
          });
          Popup.util.popups.push(this);
      }
      show() {
          if (!this.shown) {
              this.shown = new Promise(resolve => { this.finish = resolve; });
              w.document.body.append(this.dlg); this.dlg.showModal();
              fixToastrForDialogs();
              if (this.type === POPUP_TYPE.CROP) w.jQuery(this.cropImage).cropper({
                  aspectRatio: this.options.cropAspect ?? 2 / 3, autoCropArea: 1, viewMode: 2, rotatable: false,
                  crop: (event: CustomEvent) => { this.cropData = { ...event.detail, want_resize: host.getCropWantResize() }; },
              });
              this.setAutoFocus();
              Promise.resolve(this.onOpen?.(this)).catch(diagnostic);
          }
          return this.shown;
      }
      setAutoFocus({ applyAutoFocus = false } = {}) {
          const control = this.dlg.querySelector('[autofocus]') ?? (this.type === POPUP_TYPE.INPUT ? this.mainInput : this.defaultButton);
          if (!control) return;
          if (applyAutoFocus) { control.setAttribute('autofocus', ''); control.tabIndex = 0; }
          else control.focus();
      }
      private async confirmForceClose() {
          try {
              // The original may finish before the deferred frame or while its confirmation is open.
              if (!this.finish || !this.dlg.open || this.closing) return;
              const confirmation = new Popup(Popup.BuildTextWithHeader(t`Force-close Blocking Popup`, `
                  <p>${t`This action is blocking and not meant to be closed manually.`}</p>
                  <p>${t`Force-closing may leave the application in an inconsistent state.`}</p>
                  <p><strong>${t`Are you sure you want to force-close?`}</strong></p>`), POPUP_TYPE.CONFIRM, '',
              { okButton: t`Force Close`, cancelButton: t`Cancel` });
              this.forceCloseConfirm = confirmation;
              if (await confirmation.show() === POPUP_RESULT.AFFIRMATIVE && this.dlg.open && !this.closing) {
                  this.closingPrevented = false;
                  await this.complete(POPUP_RESULT.CANCELLED);
              }
          } finally { this.forceCloseConfirm = undefined; this.forceClosePending = false; }
      }
      async complete(result: number | null) {
          if (!this.finish || this.closing) return;
          this.closing = true;
          try {
              this.result = result;
              this.value = this.type === 3 ? result === null ? null : result >= 1 ? this.mainInput.value : false : result;
              if (this.type === POPUP_TYPE.CROP) this.value = result !== null && result >= POPUP_RESULT.AFFIRMATIVE
                  ? w.jQuery(this.cropImage).data('cropper').getCroppedCanvas().toDataURL('image/jpeg') : null;
              if (this.inputs.size) this.inputResults = new Map([...this.inputs].map(([id, input]) => [id, input.type === 'checkbox' ? input.checked : input.value]));
              if (this.onClosing && !await this.onClosing(this)) { this.closingPrevented = true; this.result = undefined; this.value = undefined; this.inputResults = undefined; return; }
              this.closingPrevented = false;
              Popup.util.lastResult = { value: this.value, result, inputResults: this.inputResults };
              this.dlg.close();
              fixToastrForDialogs();
              await this.forceCloseConfirm?.completeCancelled();
              await this.onClose?.(this);
              if (this.type === POPUP_TYPE.CROP) w.jQuery(this.cropImage).cropper('destroy');
              this.dlg.remove(); utils.removeFromArray(Popup.util.popups, this);
              const activeDialog = w.document.activeElement?.closest('.popup');
              const activePopup = Popup.util.popups.find(popup => popup.dlg === activeDialog);
              if (activePopup) { if (activePopup.lastFocus) activePopup.lastFocus.focus(); else activePopup.setAutoFocus(); }
              const finish = this.finish; this.finish = undefined; finish(this.value);
              return this.value;
          } finally { this.closing = false; }
      }
      completeAffirmative() { return this.complete(1); }
      completeNegative() { return this.complete(0); }
      completeCancelled() { return this.complete(null); }
      static show = {
          text: (header: string, text: string, options = {}) => new Popup(Popup.BuildTextWithHeader(header, text), 1, '', options).show(),
          confirm: (header: string, text: string, options = {}) => new Popup(Popup.BuildTextWithHeader(header, text), 2, '', options).show(),
          input: async (header: string, text: string, value = '', options = {}) => { const result = await new Popup(Popup.BuildTextWithHeader(header, text), 3, value, options).show(); return result === '' ? '' : result ? String(result) : null; },
      };
      static util: { popups: Popup[]; lastResult: any; isPopupOpen: () => boolean; getTopmostModalLayer: () => any } = {
          popups: [], lastResult: null,
          isPopupOpen: () => Popup.util.popups.some(popup => popup.dlg.open),
          getTopmostModalLayer: () => [...Popup.util.popups].reverse().find(popup => popup.dlg.open)?.dlg ?? w.document.body,
      };
      static BuildTextWithHeader<T>(header: unknown, text: T) { return header ? `<h3>${header}</h3>\n            ${text ?? ''}` : text; }
  }
  const fixToastrForDialogs = () => {
      if (!w.toastr) return;
      const dialog = Array.from(w.document.querySelectorAll('dialog[open]:not([closing])')).pop() as HTMLElement | undefined;
      let container = w.document.getElementById('toast-container');
      const present = Boolean(container);
      if (!container) {
          container = w.document.createElement('div'); container.id = 'toast-container';
          if (w.toastr.options.positionClass) container.classList.add(w.toastr.options.positionClass);
      }
      if (dialog && !dialog.contains(container)) { dialog.append(container); return; }
      if (!dialog && present) {
          if (!container.childNodes.length) container.remove();
          else {
              w.document.body.append(container);
              for (const name of [...container.classList]) if (name.startsWith('toast-')) container.classList.remove(name);
              if (w.toastr.options.positionClass) container.classList.add(w.toastr.options.positionClass);
          }
      }
  };
  if (w.toastr) {
      w.toastr.options = {
          positionClass: 'toast-top-center', closeButton: false, progressBar: false,
          showDuration: 250, hideDuration: 250, timeOut: 4000, extendedTimeOut: 10000,
          showEasing: 'linear', hideEasing: 'linear', showMethod: 'fadeIn', hideMethod: 'fadeOut', escapeHtml: true,
          onHidden: fixToastrForDialogs,
      };
      w.toastr.subscribe((notification: any) => {
          if (notification.state !== 'visible') return;
          const container = w.toastr.getContainer(notification.options, false);
          if (!container?.length) return;
          const toast = notification.options.newestOnTop ? container.children().first() : container.children().last();
          const interactable = notification.options.tapToDismiss !== false;
          toast.toggleClass('interactable', interactable);
          if (interactable) toast.attr('title', t`Tap to close`);
          else { toast.removeAttr('title'); toast.addClass('toast-non-interactable'); }
      });
  }
  const popup = { Popup, PopupUtils: { BuildTextWithHeader: Popup.BuildTextWithHeader }, POPUP_TYPE, POPUP_RESULT, fixToastrForDialogs, callGenericPopup: (content: any, type: number, value = '', options = {}) => new Popup(content, type, value, options).show() };
  return { EventEmitter, eventSource, events, utils, i18n, popup };
}
