export type HelperScope = 'global' | 'preset' | 'character';

export type HelperButton = {
    name: string;
    visible: boolean;
    [key: string]: unknown;
};

export type HelperScript = {
    type: 'script';
    id: string;
    name: string;
    enabled: boolean;
    content: string;
    info: string;
    data: Record<string, unknown>;
    button: { enabled: boolean; buttons: HelperButton[]; [key: string]: unknown };
    export_with: { data: boolean; button: boolean; [key: string]: unknown };
    [key: string]: unknown;
};

export type HelperFolder = {
    type: 'folder';
    id: string;
    name: string;
    enabled: boolean;
    scripts: HelperScript[];
    [key: string]: unknown;
};

export type HelperTree = HelperScript | HelperFolder;

export type HelperSnapshot = {
    scope: HelperScope;
    name: string;
    revision: string;
    data: Record<string, unknown>;
    characterId?: string;
    legacyRevision?: string;
    migrationAvailable: boolean;
};
