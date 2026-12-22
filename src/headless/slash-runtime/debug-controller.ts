import type { Executor, NativeSlashArguments, SlashCommandClosure } from './index.js';

/** Source-derived SlashCommandDebugController (AGPL-3.0), without debugger UI. */
export class SlashCommandDebugController {
    stack: SlashCommandClosure[] = [];
    cmdStack: Executor[] = [];
    stepStack: boolean[] = [];
    isStepping = false;
    isSteppingInto = false;
    isSteppingOut = false;
    namedArguments?: NativeSlashArguments;
    unnamedArguments?: string | SlashCommandClosure | (string | SlashCommandClosure)[];
    continuePromise?: Promise<boolean> | null;
    continueResolver?: (stepping: boolean) => void;
    onBreakPoint!: (closure: SlashCommandClosure, executor: Executor) => Promise<boolean>;

    testStepping(closure: SlashCommandClosure): boolean | undefined {
        return this.stepStack[this.stack.indexOf(closure)];
    }
    down(closure: SlashCommandClosure): void {
        this.stack.push(closure);
        if (this.stepStack.length < this.stack.length) this.stepStack.push(this.isSteppingInto);
    }
    up(): void {
        this.stack.pop();
        while (this.cmdStack.length > this.stack.length) this.cmdStack.pop();
        this.stepStack.pop();
    }
    setExecutor(executor: Executor): void { this.cmdStack[this.stack.length - 1] = executor; }
    resume(): void {
        this.continueResolver?.(false);
        this.continuePromise = null;
        this.stepStack.forEach((_, index) => this.stepStack[index] = false);
    }
    step(): void {
        this.stepStack.forEach((_, index) => this.stepStack[index] = true);
        this.continueResolver?.(true);
        this.continuePromise = null;
    }
    stepInto(): void {
        this.isSteppingInto = true;
        this.stepStack.forEach((_, index) => this.stepStack[index] = true);
        this.continueResolver?.(true);
        this.continuePromise = null;
    }
    stepOut(): void {
        this.isSteppingOut = true;
        this.stepStack[this.stepStack.length - 1] = false;
        this.continueResolver?.(false);
        this.continuePromise = null;
    }
    async awaitContinue(): Promise<boolean> {
        this.continuePromise ??= new Promise(resolve => { this.continueResolver = resolve; });
        this.isStepping = await this.continuePromise;
        return this.isStepping;
    }
    async awaitBreakPoint(closure: SlashCommandClosure, executor: Executor): Promise<boolean> {
        this.isStepping = await this.onBreakPoint(closure, executor);
        return this.isStepping;
    }
}
