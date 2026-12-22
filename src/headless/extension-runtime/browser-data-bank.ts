type BankRow = { name: string; url: string; text?: string; size?: number; created?: number };
type BankScope = { target: string; label: string };
type BankHost = {
    document: Document;
    popup: any;
    show(content: HTMLElement | string, type: number, options: object): Promise<unknown>;
    files: boolean;
    downloads: boolean;
    scopes(): BankScope[];
    capture(): () => void;
    rows(target: string): BankRow[];
    disabled(): Set<string>;
    read(url: string): Promise<string>;
    upload(file: File, target: string): Promise<string>;
    change(action: string, target: string, row: BankRow): Promise<void>;
    remove(row: BankRow, target: string, callback: () => void, confirm?: boolean): Promise<void>;
    download(text: string, name: string): void;
    copyControls(content: HTMLElement): void;
    size(bytes: number): string;
    diagnostic(error: unknown): void;
};

/** Serialized into the approved browser. Source: scripts/chats.js#openAttachmentManager. */
export function installBrowserDataBank(host: BankHost) {
    const { document, popup } = host;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
        const node = document.createElement(tag);
        node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };
    const button = (label: string, className: string) => {
        const control = element('button', className, label);
        control.type = 'button';
        return control;
    };
    const container = element('div', 'flex-container');
    container.id = 'data_bank_wand_container';
    const launch = button('Data Bank', 'list-group-item menu_button menu_button_icon');
    launch.id = 'manageAttachments';
    container.append(launch);
    menu.append(container);
    let sortOrder = 'created:desc';
    let manager: any;
    let retired = false;
    const open = async () => {
        if (retired || manager) return;
        const checkOwner = host.capture();
        const scopes = host.scopes();
        const root = element('div', 'dataBankAttachments');
        const filters = element('div', 'bankFilters');
        const search = element('input', 'attachmentSearch');
        search.id = 'attachmentSearch'; search.type = 'search'; search.placeholder = 'Search files';
        search.setAttribute('aria-label', 'Search files'); search.autofocus = true;
        const sort = element('select', 'attachmentSort');
        sort.id = 'attachmentSort'; sort.setAttribute('aria-label', 'Sort files');
        for (const [field, order, title] of [['created', 'desc', 'Newest first'], ['created', 'asc', 'Oldest first'], ['name', 'asc', 'Name (A-Z)'], ['name', 'desc', 'Name (Z-A)'], ['size', 'asc', 'Smallest first'], ['size', 'desc', 'Largest first']]) {
            const option = element('option', '', title);
            option.value = `${field}:${order}`; option.dataset.sortField = field; option.dataset.sortOrder = order;
            option.selected = option.value === sortOrder;
            sort.append(option);
        }
        filters.append(search, sort);
        const sections = element('div', 'bankSections');
        const status = element('div', 'bankStatus'); status.setAttribute('role', 'status');
        root.append(element('h2', '', 'Data Bank'), filters, status, sections);
        let busy = false;
        const dialog = new popup.Popup(root, popup.POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true, onClosing: () => !busy || manager !== dialog });
        const check = () => {
            checkOwner();
            if (retired || manager !== dialog || !root.isConnected || !dialog.dlg.open) throw Error('Data Bank closed. Inspect files before making more changes.');
        };
        const run = async (operation: () => Promise<void>, refresh: boolean) => {
            if (busy) return;
            busy = true; root.inert = true; status.textContent = '';
            try {
                check();
                await operation();
                check();
                if (refresh) render();
            } catch (error) {
                if (!retired && manager === dialog) {
                    status.textContent = error instanceof Error ? error.message : String(error);
                    if (refresh) status.append(' Check saved files and links before trying again.');
                }
            } finally { busy = false; root.inert = false; }
        };
        const action = (label: string, className: string, operation: () => Promise<void>, refresh = true) => {
            const control = button(label, className);
            control.addEventListener('click', () => { if (root.contains(control)) void run(operation, refresh); });
            return control;
        };
        const confirm = async (content: HTMLElement | string, okButton: string) => {
            const result = await host.show(content, popup.POPUP_TYPE.CONFIRM, { okButton, cancelButton: 'Cancel' });
            check();
            return result === popup.POPUP_RESULT.AFFIRMATIVE;
        };
        const read = async (row: BankRow) => {
            const text = row.text || await host.read(row.url);
            check();
            return text;
        };
        const view = async (row: BankRow) => {
            const content = element('div', 'file_modal textarea_compact fontsize90p');
            const pre = element('pre', '');
            pre.append(element('code', 'txt', await read(row)));
            content.append(pre); host.copyControls(content);
            await host.show(content, popup.POPUP_TYPE.TEXT, { wide: true, large: true });
        };
        const replace = async (row: BankRow, source: string, target: string, name: string, text: string) => {
            const file = new File([text], name, { type: 'text/plain' });
            if (!name || name.length > 255 || /[\\\u0000-\u001f\u007f-\u009f]/.test(name) || file.size > 4 * 1024 * 1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(text)) throw Error('Use a valid file name and up to 4 MiB of plain text.');
            await host.remove(row, source, () => {}, false);
            check();
            await host.upload(file, target);
        };
        const notepad = async (source: string, row?: BankRow) => {
            const text = row ? await read(row) : '';
            const form = element('div', 'bankNotepad');
            const name = element('input', 'text_pole'); name.id = name.name = 'notepadFileName'; name.value = row?.name ?? 'Notes.txt'; name.maxLength = 255;
            const body = element('textarea', 'text_pole'); body.id = body.name = 'notepadFileContent'; body.value = text; body.rows = 10;
            const title = element('label', '', 'File name'); title.htmlFor = name.id;
            const content = element('label', '', 'Text'); content.htmlFor = body.id;
            form.append(title, name, content, body);
            if (row) form.append('Saving deletes the original file before uploading its replacement.');
            if (!await confirm(form, 'Save')) return;
            if (!row) await host.upload(new File([body.value], name.value, { type: 'text/plain' }), source);
            else if (row.name !== name.value || body.value !== text) await replace(row, source, source, name.value, body.value);
        };
        const move = async (row: BankRow, source: string) => {
            const form = element('label', '', `Move ${row.name} to `);
            const target = element('select', 'moveAttachmentTarget');
            for (const scope of scopes) {
                const option = element('option', '', scope.label); option.value = scope.target; option.selected = scope.target === source;
                target.append(option);
            }
            form.append(target, element('p', '', 'Moving deletes the original file before uploading a new copy.'));
            if (!await confirm(form, 'Move') || target.value === source) return;
            const destination = target.value;
            if (!scopes.some(scope => scope.target === destination)) throw Error('Select an available Data Bank destination.');
            await replace(row, source, destination, row.name, await read(row));
        };
        const bulk = element('div', 'bankBulk');
        const selected = new Map<HTMLInputElement, { row: BankRow; source: string }>();
        if (host.files) {
            const toggle = element('input', 'attachmentsBulkEditCheckbox'); toggle.type = 'checkbox';
            const label = element('label', 'attachmentsBulkEditButton'); label.append(toggle, ' Bulk edit'); filters.append(label);
            bulk.hidden = true; filters.after(bulk);
            toggle.addEventListener('change', () => {
                bulk.hidden = !toggle.checked;
                for (const box of selected.keys()) box.hidden = bulk.hidden;
            });
            for (const [title, value] of [['Select all', true], ['Select none', false]] as const) {
                const select = button(title, value ? 'bulkActionSelectAll' : 'bulkActionSelectNone');
                select.addEventListener('click', () => { for (const box of selected.keys()) box.checked = value; });
                bulk.append(select);
            }
            for (const title of ['Enable', 'Disable', 'Delete']) bulk.append(action(title, `bulkAction${title}`, async () => {
                const items = [...selected].filter(([box]) => box.checked);
                if (!items.length) { status.textContent = 'Select at least one file.'; return; }
                if (title === 'Delete' && !await confirm('Are you sure you want to delete the selected attachments?', 'Delete')) return;
                const done = new Set<string>();
                for (const [, { row, source }] of items) {
                    check();
                    const key = title === 'Delete' ? `${source}:${row.url}` : row.url;
                    if (done.has(key)) continue;
                    done.add(key);
                    if (title === 'Delete') await host.remove(row, source, () => {}, false);
                    else await host.change(title === 'Enable' ? 'enable-all' : 'disable', source, row);
                }
                toggle.checked = false; bulk.hidden = true;
            }));
        }
        const render = () => {
            checkOwner();
            const query = search.value.toLowerCase();
            const [field, order] = sortOrder.split(':');
            const disabled = host.disabled();
            const checked = new Set<string>();
            for (const [box, { source, row }] of selected) if (box.checked) checked.add(`${source}:${row.url}`);
            selected.clear(); sections.replaceChildren();
            for (const { target, label } of scopes) {
                const block = element('section', target + 'AttachmentsBlock');
                const header = element('h3', target + 'AttachmentsTitle'); header.append(element('span', target + 'AttachmentsName', label));
                if (host.files) {
                    const input = element('input', 'bankUpload'); input.type = 'file'; input.hidden = true; input.multiple = true;
                    const add = button('Upload', 'openActionModalButton');
                    add.addEventListener('click', () => input.click());
                    input.addEventListener('change', () => {
                        if (!input.files?.length || !root.contains(input)) return;
                        const files = Array.from(input.files); input.value = '';
                        void run(async () => { for (const file of files) { check(); await host.upload(file, target); } }, true);
                    });
                    header.append(input, add, action('New note', 'bankNewNote', () => notepad(target)));
                }
                const list = element('div', `${target}AttachmentsList attachmentsList`);
                block.append(header, list); sections.append(block);
                const rows = host.rows(target).filter(row => typeof row?.name === 'string' && typeof row.url === 'string' && row.name.toLowerCase().includes(query));
                const number = (row: BankRow) => (field === 'size' ? row.size : row.created) ?? 0;
                rows.sort((a, b) => (field === 'name' ? a.name.localeCompare(b.name) : number(a) - number(b)) * (order === 'asc' ? 1 : -1));
                if (!rows.length) list.append(element('small', '', query ? 'No matching files' : 'No files'));
                for (const row of rows) {
                    const off = disabled.has(row.url);
                    const item = element('div', 'attachmentListItem' + (off ? ' disabled' : ''));
                    item.dataset.attachmentSource = target; item.dataset.attachmentUrl = row.url;
                    if (host.files) {
                        const box = element('input', 'attachmentListItemCheckbox'); box.type = 'checkbox'; box.hidden = bulk.hidden;
                        box.checked = checked.has(`${target}:${row.url}`); box.setAttribute('aria-label', `Select ${row.name}`);
                        selected.set(box, { row, source: target }); item.append(box);
                    }
                    const details = element('div', 'bankFile');
                    const name = action(row.name, 'attachmentListItemName viewAttachmentButton', () => view(row), false); name.title = row.url;
                    details.append(name);
                    if (off) details.append(element('small', 'bankDisabled', 'Disabled'));
                    if (typeof row.size === 'number') details.append(element('small', 'attachmentListItemSize', host.size(row.size)));
                    if (typeof row.created === 'number') details.append(element('small', 'attachmentListItemCreated', new Date(row.created).toLocaleString()));
                    const controls = element('div', 'bankActions'); item.append(details, controls);
                    if (host.downloads) controls.append(action('Download', 'downloadAttachmentButton', async () => host.download(await read(row), row.name), false));
                    if (host.files) {
                        controls.append(action(off ? 'Enable' : 'Disable', off ? 'enableAttachmentButton' : 'disableAttachmentButton', () => host.change(off ? 'enable-all' : 'disable', target, row)),
                            action('Edit', 'editAttachmentButton', () => notepad(target, row)));
                        if (scopes.length > 1) controls.append(action('Move', 'moveAttachmentButton', () => move(row, target)));
                        controls.append(action('Delete', 'deleteAttachmentButton', () => host.remove(row, target, () => {})));
                    }
                    list.append(item);
                }
            }
        };
        search.addEventListener('input', render);
        sort.addEventListener('change', () => { sortOrder = sort.value; render(); });
        manager = dialog;
        try { render(); await dialog.show(); }
        finally { if (manager === dialog) manager = undefined; }
    };
    const clicked = () => { void open().catch(host.diagnostic); };
    launch.addEventListener('click', clicked);
    return {
        close() {
            const dialog = manager;
            manager = undefined;
            if (dialog) void dialog.completeCancelled().catch(host.diagnostic);
        },
        dispose() { retired = true; launch.removeEventListener('click', clicked); container.remove(); },
    };
}
