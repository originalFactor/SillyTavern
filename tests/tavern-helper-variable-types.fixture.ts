const helper: Window['TavernHelper'] = window.TavernHelper;

const current: Record<string, any> = helper.getVariables();
const replaced: void = helper.replaceVariables(current);
const updated: Record<string, any> = helper.updateVariablesWith(values => values);
const updatedAsync: Promise<Record<string, any>> = helper.updateVariablesWith(async values => values);
const assigned: Record<string, any> = helper.insertOrAssignVariables({ value: 1 });
const inserted: Record<string, any> = helper.insertVariables({ value: 1 });
const deleted: { variables: Record<string, any>; delete_occurred: boolean } = helper.deleteVariable('value');
const filteredEntries: Promise<LorebookEntry[]> = helper.getLorebookEntries('Book', { filter: { comment: 'greeting', keys: ['friendly'] } });
const defaultRegexes: TavernRegex[] = helper.getTavernRegexes();
const legacyRegexes: TavernRegex[] = helper.getTavernRegexes({ scope: 'character', enable_state: 'disabled' });
const scopedLegacyRegexes: TavernRegex[] = helper.getTavernRegexes({ type: 'global', scope: 'all', enable_state: 'all' });
const replacedDefaultRegexes: Promise<void> = helper.replaceTavernRegexes(defaultRegexes);
const updatedDefaultRegexes: Promise<TavernRegex[]> = helper.updateTavernRegexesWith(rules => rules);
const replacedLegacyRegexes: Promise<void> = helper.replaceTavernRegexes(defaultRegexes, { scope: 'global' });
const updatedLegacyRegexes: Promise<TavernRegex[]> = helper.updateTavernRegexesWith(rules => rules, { scope: 'character' });
const orderedRoleImages: Promise<string> = helper.generateRaw({ ordered_prompts: [{ role: 'user', content: 'Describe this image', image: ['data:image/png;base64,AA=='] }] });
const savedModels: Promise<string[]> = helper.getModelList();
const explicitModels: Promise<string[]> = helper.getModelList({ apiurl: 'https://models.example/v1', key: 'private-value' });
const helperClientTools: Promise<string | GenerateDetailedResult> = helper.generate({
  tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
  client_tool_execution: true,
  tool_metadata: { lookup: { displayName: 'Lookup', stealth: true } },
});

// @ts-expect-error Unknown variable scopes must remain rejected.
helper.getVariables({ type: 'unknown' });

void [replaced, updated, updatedAsync, assigned, inserted, deleted];
