// What users and pages get from the existing rows, with no adapter. The pages keep passing the same presets, so each must still
// show, announce and call back what it did at the base: presets.json was written there with this file (WRITE=1).
import {cleanup, fireEvent, screen} from '@testing-library/react-native';
import fs from 'fs';
import React from 'react';
import {View} from 'react-native';
import CONST from '@src/CONST';
import type {Any} from './rowKit';
import {colorsUnder, factsOf, preset, rowOf, seed, show} from './rowKit';

jest.setTimeout(120000);

beforeAll(seed);
afterEach(cleanup);

const FACTS = `${__dirname}/presets.json`;
const icon = {source: 'https://example.com/a.png', type: CONST.ICON_TYPE_AVATAR, name: 'Alice Archer', id: 2};
const ITEM = {keyForList: 'k', text: 'Alice Archer', alternateText: 'alice@corp.example', isSelected: false};
const long = {isMultilineSupported: true, isAlternateTextMultilineSupported: true, alternateTextNumberOfLines: 3, titleNumberOfLines: 2};
const CASES: Record<string, [string, Any, Any?]> = {
    single: ['SingleSelectListItem', ITEM],
    'single, selected': ['SingleSelectListItem', {...ITEM, isSelected: true}],
    'single, disabled': ['SingleSelectListItem', {...ITEM, isDisabled: true}, {isDisabled: true}],
    'single, button on the left': ['SingleSelectListItem', ITEM, {selectionButtonPosition: CONST.SELECTION_BUTTON_POSITION.LEFT}],
    'single, no button': ['SingleSelectListItem', {...ITEM, shouldHideSelectionButton: true}],
    'single, with elements': ['SingleSelectListItem', {...ITEM, leftElement: <View testID="left" />, rightElement: <View testID="right" />}],
    'single with avatar': ['SingleSelectWithAvatarListItem', {...ITEM, icons: [icon]}],
    multi: ['MultiSelectListItem', ITEM],
    'multi, selected, avatar': ['MultiSelectListItem', {...ITEM, isSelected: true, icons: [icon]}],
    user: ['UserListItem', {...ITEM, accountID: 2}],
    'user, many': ['UserListItem', {...ITEM, accountID: 2, isSelected: true}, {canSelectMultiple: true}],
    'user, dot': ['UserListItem', {...ITEM, accountID: 2, brickRoadIndicator: 'error'}],
    'user, dot, selected': ['UserListItem', {...ITEM, accountID: 2, brickRoadIndicator: 'error', isSelected: true}],
    'user, plain title': ['UserListItem', {...ITEM, accountID: 2, isBold: false}],
    'user, second login': ['UserListItem', {...ITEM, accountID: 2, invitedSecondaryLogin: 'second@corp.example'}],
    bare: ['BareUserListItem', {...ITEM, accountID: 2, rightElement: <View testID="right" />}],
    invite: ['InviteMemberListItem', {...ITEM, accountID: 2}, {canSelectMultiple: true}],
    'invite, member already': ['InviteMemberListItem', {...ITEM, accountID: 2, isDisabled: true}, {canSelectMultiple: true, isDisabled: true}],
    'user filter': ['UserSelectionListItem', {...ITEM, accountID: 2, login: 'alice@corp.example', icons: [icon]}, {canSelectMultiple: true}],
    card: ['CardListItem', {keyForList: 'k', text: 'Alice Archer', isSelected: false, lastFourPAN: '1234', cardName: 'Travel card', isVirtual: true}, {canSelectMultiple: true}],
};

async function facts([name, item, props]: [string, Any, Any?]) {
    const Row = preset(name);
    const onSelectRow = jest.fn();
    await show(
        <Row
            item={item}
            keyForList="k"
            showTooltip={false}
            onSelectRow={onSelectRow}
            shouldPreventEnterKeySubmit
            {...props}
        />,
    );
    const seen: Any = factsOf(rowOf('k'));
    seen.elements = ['left', 'right'].filter((id) => screen.queryByTestId(id, {includeHiddenElements: true}));
    fireEvent.press(rowOf('k'));
    seen.pressed = onSelectRow.mock.calls.map((c) => c[0].keyForList);
    cleanup();
    return JSON.parse(JSON.stringify(seen));
}

describe('presets', () => {
    it('presets-unchanged', async () => {
        const now: Any = {};
        for (const [name, scenario] of Object.entries(CASES)) {
            now[name] = await facts(scenario).catch((e: Error) => `crashes: ${e.message.split('\n')[0]}`);
        }
        if (process.env.WRITE === '1') {
            fs.writeFileSync(FACTS, `${JSON.stringify(now, null, 1)}\n`);
            return;
        }
        const before = JSON.parse(fs.readFileSync(FACTS, 'utf8'));
        const changed = Object.keys(before).flatMap((name) =>
            Object.keys(before[name])
                .filter((k) => JSON.stringify(before[name][k]) !== JSON.stringify(now[name][k]))
                .map((k) => `${name}: ${k} was ${JSON.stringify(before[name][k])}, is ${JSON.stringify(typeof now[name] === 'string' ? now[name] : now[name][k])}`),
        );
        expect(changed).toEqual([]);
    });

    // The issue: "avatar focus border via context isFocusVisible; MemberRightIcon badge on visual focus". A list focuses its first
    // or selected row when it opens, and shows that only once the user presses an arrow key.
    it('focus-look', async () => {
        const MemberRightIcon = (require('@pages/workspace/MemberRightIcon') as Any).default;
        const look = async (name: string, props: Any) => {
            const Row = preset(name);
            const badge = (
                <View testID="badge">
                    <MemberRightIcon
                        role={CONST.POLICY.ROLE.ADMIN}
                        login="alice@corp.example"
                    />
                </View>
            );
            await show(
                <Row
                    item={{...ITEM, isSelected: undefined, reportID: '11', rightElement: badge}}
                    keyForList="k"
                    showTooltip={false}
                    onSelectRow={() => {}}
                    {...props}
                />,
            );
            const inBadge = colorsUnder(screen.getByTestId('badge', {includeHiddenElements: true})).join();
            const row = rowOf('k')
                .children.flatMap((c: Any) => (typeof c === 'string' ? [] : colorsUnder(c)))
                .join();
            cleanup();
            return {inBadge, avatar: row.replace(inBadge, '')};
        };
        const wrong: string[] = [];
        for (const name of ['UserListItem', 'BareUserListItem', 'InviteMemberListItem']) {
            const resting = await look(name, {});
            const first = await look(name, {isFocused: true, isFocusVisible: false});
            const visible = await look(name, {isFocused: true, isFocusVisible: true});
            for (const part of ['inBadge', 'avatar'] as const) {
                const what = `${name}: the ${part === 'avatar' ? 'avatar border' : 'role badge'}`;
                if (first[part] !== resting[part]) {
                    wrong.push(`${what} shows focus before the row does`);
                }
                if (visible[part] === resting[part]) {
                    wrong.push(`${what} does not show the row's focus`);
                }
            }
        }
        expect(wrong).toEqual([]);
    });
});
