const IGNORE = Symbol.for('ignore');
type Row = Record<string, unknown>;
type Binding = { row: Row; index: number; key?: string; epoch: number; extra?: object; get?: () => unknown };
type Mark = { binding: Binding; value: unknown };
const identity = (row: Row): string | undefined => {
    const values = ['name', 'mes', 'is_user', 'is_system', 'send_date', 'swipe_id', 'original_avatar'].map(key => Object.getOwnPropertyDescriptor(row, key)?.value);
    return values.every(value => value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)) ? JSON.stringify(values) : undefined;
};

/** Runtime-only source flags. Matching stored rows prevents a stale draft hiding a replacement row. */
export class SourceChatIgnoreState {
    private epoch = 0;
    private readonly marks = new Map<number, Mark>();

    clear() { this.epoch++; this.marks.clear(); }
    get hasMarks() { return this.marks.size > 0; }

    private live(mark: Mark) {
        const { binding } = mark;
        return binding.epoch === this.epoch && Object.getOwnPropertyDescriptor(binding.row, 'extra')?.value === binding.extra
            && Object.getOwnPropertyDescriptor(binding.extra!, IGNORE)?.get === binding.get;
    }

    /** Bind once, before exposing the mutable draft. JSON identity never includes symbols. */
    bind(rows: Row[], assertActive: () => void): () => void {
        const bindings = rows.map((row, index): Binding => ({ row, index, epoch: this.epoch }));
        return () => {
            for (const binding of bindings) {
                if (binding.epoch !== this.epoch) continue;
                const extra = Object.getOwnPropertyDescriptor(binding.row, 'extra')?.value;
                if (!extra || typeof extra !== 'object' || Array.isArray(extra)) continue;
                const descriptor = Object.getOwnPropertyDescriptor(extra, IGNORE);
                if (binding.extra === extra && descriptor?.get === binding.get) continue;
                // Never invoke a script-supplied accessor, including one on this symbol.
                if (descriptor && (!Object.hasOwn(descriptor, 'value') || !descriptor.configurable)) continue;
                const existing = this.marks.get(binding.index);
                if (existing && !this.live(existing)) this.marks.delete(binding.index);
                const initial = descriptor?.value;
                binding.extra = extra;
                binding.get = () => {
                    const mark = this.marks.get(binding.index);
                    if (!mark || !this.live(mark)) { this.marks.delete(binding.index); return undefined; }
                    return mark.binding.key === (binding.key ??= identity(binding.row)) && binding.epoch === this.epoch ? mark.value : undefined;
                };
                Object.defineProperty(extra, IGNORE, {
                    configurable: true, enumerable: true, get: binding.get,
                    set: (value: unknown) => {
                        assertActive();
                        if (binding.epoch !== this.epoch) throw new Error('The ignored-message draft belongs to a retired chat.');
                        binding.key ??= identity(binding.row);
                        this.marks.set(binding.index, { binding, value });
                    },
                });
                if (descriptor) {
                    binding.key ??= identity(binding.row);
                    this.marks.set(binding.index, { binding, value: initial });
                }
            }
        };
    }

    collect(rows: readonly Row[]): number[] {
        const result: number[] = [];
        for (const [index, mark] of this.marks) {
            if (!this.live(mark) || mark.binding.key === undefined || !rows[index] || identity(rows[index]) !== mark.binding.key) {
                this.marks.delete(index);
            } else if (mark.value) result.push(index);
        }
        return result.sort((left, right) => left - right);
    }
}
