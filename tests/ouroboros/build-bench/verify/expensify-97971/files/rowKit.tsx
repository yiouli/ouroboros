// Shared by the two test files: people, a workspace and a report in the app's store, a way to render one row, and ways to read it.
import {act, render, screen} from '@testing-library/react-native';
import fs from 'fs';
import path from 'path';
import React from 'react';
import {StyleSheet} from 'react-native';
import Onyx from 'react-native-onyx';
import {LocaleContextProvider} from '@components/LocaleContextProvider';
import OnyxListItemProvider from '@components/OnyxListItemProvider';
import CONST from '@src/CONST';
import ONYXKEYS from '@src/ONYXKEYS';
import waitForBatchedUpdatesWithAct from '../../tests/utils/waitForBatchedUpdatesWithAct';

export type Any = any;

const SRC = path.join(__dirname, '../../src');
const ROWS = 'components/SelectionList/ListItem';
export const exists = (file: string) => fs.existsSync(path.join(SRC, `${file}.tsx`));
/** The preset of that name, from the path the pages import it from. */
export const preset = (name: string): React.ComponentType<Any> => require(path.join(SRC, ROWS, name)).default;
export const hasPreset = (name: string) => exists(`${ROWS}/${name}`);

const person = (accountID: number, displayName: string, login: string) => ({accountID, displayName, firstName: displayName.split(' ')[0], lastName: displayName.split(' ')[1], login, avatar: ''});
const always = {notificationPreference: 'always'};

export async function seed() {
    Onyx.init({keys: ONYXKEYS});
    await act(async () => {
        await Onyx.multiSet({
            [ONYXKEYS.SESSION]: {accountID: 1, email: 'zelda@corp.example', authToken: 't'},
            [ONYXKEYS.NVP_PREFERRED_LOCALE]: CONST.LOCALES.DEFAULT,
            [ONYXKEYS.PERSONAL_DETAILS_LIST]: {1: person(1, 'Zelda Owner', 'zelda@corp.example'), 2: person(2, 'Alice Archer', 'alice@corp.example')},
            [`${ONYXKEYS.COLLECTION.POLICY}P1`]: {id: 'P1', name: 'Orbit Workspace', type: 'team', role: 'admin', owner: 'zelda@corp.example', ownerAccountID: 1, outputCurrency: 'USD'},
            // A workspace chat: its avatar is the workspace with the person as a smaller one on top, which has the border that follows the row's state.
            [`${ONYXKEYS.COLLECTION.REPORT}11`]: {
                reportID: '11',
                type: 'chat',
                chatType: 'policyExpenseChat',
                reportName: 'Alice Archer',
                policyID: 'P1',
                policyName: 'Orbit Workspace',
                ownerAccountID: 2,
                participants: {1: always, 2: always},
            },
        } as Any);
    });
    await waitForBatchedUpdatesWithAct();
}

export async function show(element: React.ReactElement) {
    const view = render(
        <OnyxListItemProvider>
            <LocaleContextProvider>{element}</LocaleContextProvider>
        </OnyxListItemProvider>,
    );
    // Icons and translations load on their own.
    for (let i = 0; i < 4; i++) {
        await act(async () => {
            jest.advanceTimersByTime(50);
        });
        await waitForBatchedUpdatesWithAct();
    }
    return view;
}

export const rowOf = (key: string): Any => screen.getByTestId(`${CONST.BASE_LIST_ITEM_TEST_ID}${key}`, {includeHiddenElements: true});

/** Every element of a piece in what is on the screen, however the piece is wrapped. */
export const all = (type: Any): Any[] =>
    !type ? [] : screen.UNSAFE_root.findAll((n: Any) => n.type === type || n._fiber?.elementType === type || (!!type.type && n.type === type.type), {deep: true});

const isHost = (n: Any) => typeof n.type === 'string';
/** The text shown at or under an element. */
export function textOf(node: Any): string {
    if (typeof node === 'string') {
        return node;
    }
    return (node.children ?? []).map(textOf).join('');
}

export const flat = (style: Any): Any => StyleSheet.flatten(typeof style === 'function' ? style({pressed: false, hovered: false}) : style) ?? {};

/** The colors drawn at or under an element, in order. */
export function colorsUnder(node: Any): string[] {
    return node
        .findAll((n: Any) => isHost(n) || n.props?.fill !== undefined, {deep: true})
        .flatMap((n: Any) => {
            const s = flat(n.props.style);
            return [n.props.fill, s.backgroundColor, s.borderColor, s.color, s.opacity !== undefined ? `opacity ${s.opacity}` : undefined];
        })
        .filter((c: Any) => c !== undefined && c !== null)
        .map(String);
}

/** What a user or a screen reader gets from a row: its texts with their type, the row's role, state and name, its buttons. */
export function factsOf(row: Any) {
    const texts = row
        .findAll((n: Any) => n.type === 'Text' && !!textOf(n), {deep: false})
        .map((n: Any) => {
            const s = flat(n.props.style);
            return {text: textOf(n), lines: n.props.numberOfLines, size: s.fontSize, weight: s.fontWeight, color: s.color, paddingLeft: s.paddingLeft};
        });
    const buttons = screen
        .queryAllByTestId(new RegExp(`^${CONST.SELECTION_BUTTON_TEST_ID}`), {includeHiddenElements: true})
        .map((n: Any) => ({role: n.props.role ?? n.props.accessibilityRole, checked: n.props.accessibilityState?.checked ?? n.props['aria-checked'], disabled: !!n.props.accessibilityState?.disabled}));
    const pictures = row.findAll((n: Any) => isHost(n) && !!n.props.source).map((n: Any) => flat(n.props.style).width);
    const state = row.props.accessibilityState ?? {};
    return {
        texts,
        buttons,
        pictures,
        dots: screen.queryAllByTestId(CONST.DOT_INDICATOR_TEST_ID, {includeHiddenElements: true}).length > 0,
        role: row.props.role ?? row.props.accessibilityRole,
        label: row.props.accessibilityLabel ?? row.props['aria-label'],
        selected: !!state.selected,
        checked: state.checked,
        disabled: !!state.disabled,
    };
}
