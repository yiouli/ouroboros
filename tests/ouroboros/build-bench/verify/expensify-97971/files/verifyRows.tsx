// The shared pieces of a row: they work when a page puts a row together itself, they learn the row's state from the row, and
// the existing rows are made of them. A row counts as made of a piece when the text or mark it shows is drawn by that very
// component, so a fix to the piece reaches the row. pieces.tsx (the adapter) says which components they are.
import {act, cleanup, fireEvent, screen} from '@testing-library/react-native';
import React from 'react';
import {View} from 'react-native';
import CONST from '@src/CONST';
import type {Any} from './rowKit';
import {all, colorsUnder, exists, hasPreset, preset, rowOf, seed, show, textOf} from './rowKit';

const {pieces, GranularRow} = require('./pieces') as Any;

jest.setTimeout(60000);
// Tests run the phone build, where nothing can hover.
jest.mock('@libs/DeviceCapabilities', () => ({...jest.requireActual<object>('@libs/DeviceCapabilities'), hasHoverSupport: () => true}));
// The split row asks the screen around it for its navigation and its opening animation, and no screen is here.
jest.mock('@hooks/useAutoFocusInput', () => () => ({inputCallbackRef: () => {}}));
jest.mock('@hooks/useScreenWrapperTransitionStatus', () => () => ({didScreenTransitionEnd: true}));

beforeAll(seed);
afterEach(cleanup);

const icon = {source: 'https://example.com/a.png', type: CONST.ICON_TYPE_AVATAR, name: 'Alice Archer', id: 2};
const ITEM = {keyForList: 'k', text: 'Alice Archer', alternateText: 'alice@corp.example', isSelected: false};

function need(names: string[]) {
    const missing = names.filter((n) => (n === 'avatars' ? !pieces.avatars?.filter(Boolean).length : !pieces[n]));
    if (missing.length) {
        throw new Error(`the change has no shared piece for: ${missing.join(', ')}`);
    }
}
const inPiece = (name: string, text: string) => all(pieces[name]).some((n) => textOf(n) === text);

/** Renders a preset and lists which of the pieces it should be made of it isn't. */
async function madeOf(name: string, item: Any, {title, subtitle, others = []}: {title?: string; subtitle?: string; others?: string[]}, props: Any = {}) {
    const Row = preset(name);
    await show(
        <Row
            item={item}
            keyForList={item.keyForList}
            showTooltip={false}
            onSelectRow={() => {}}
            {...props}
        />,
    );
    const wrong: string[] = [];
    if (!all(pieces.Pressable).some((n) => n.findAll((d: Any) => d.props?.testID === `${CONST.BASE_LIST_ITEM_TEST_ID}${item.keyForList}`).length)) {
        wrong.push('the shared pressable');
    }
    if (title && !inPiece('Title', title)) {
        wrong.push('Title');
    }
    if (subtitle && !inPiece('Subtitle', subtitle)) {
        wrong.push('Subtitle');
    }
    wrong.push(...others.filter((o) => (o === 'avatar' ? !(pieces.avatars ?? []).some((a: Any) => all(a).length) : !all(pieces[o]).length)));
    cleanup();
    return wrong.map((w) => `${name} is not made with ${w}`);
}

describe('rows', () => {
    it('composed-row', async () => {
        need(['Pressable', 'TextColumn', 'Title', 'Subtitle', 'RBRIndicator', 'RightCaret', 'avatars']);
        const onSelectRow = jest.fn();
        const item = {...ITEM, reportID: '11', brickRoadIndicator: 'error'};
        await show(
            <GranularRow
                item={item}
                onSelectRow={onSelectRow}
            />,
        );
        expect(inPiece('Title', item.text)).toBe(true);
        expect(inPiece('Subtitle', item.alternateText)).toBe(true);
        expect(textOf(rowOf('k'))).toContain(item.alternateText);
        expect(screen.getByTestId(CONST.DOT_INDICATOR_TEST_ID, {includeHiddenElements: true})).toBeTruthy();
        expect(all(pieces.RightCaret)).toHaveLength(1);
        expect((pieces.avatars ?? []).flatMap((a: Any) => all(a)).length).toBeGreaterThan(0);
        fireEvent.press(rowOf('k'));
        expect(onSelectRow).toHaveBeenCalledTimes(1);
        expect(onSelectRow.mock.calls[0][0]).toMatchObject({keyForList: 'k', text: item.text});
    });

    it('state-from-row', async () => {
        need(['Pressable', 'RightCaret']);
        const UserRow = preset('UserListItem');
        const hasAvatars = !!pieces.avatars?.filter(Boolean).length;
        const lookOf = async (Row: Any, props: Any, hover: boolean) => {
            await show(
                <Row
                    item={{...ITEM, reportID: '11'}}
                    keyForList="k"
                    showTooltip={false}
                    onSelectRow={() => {}}
                    {...props}
                />,
            );
            if (hover) {
                await act(async () => {
                    fireEvent(rowOf('k'), 'mouseEnter', {});
                    fireEvent(rowOf('k'), 'hoverIn', {});
                });
            }
            const result = {
                caret: Row === GranularRow ? colorsUnder(all(pieces.RightCaret)[0]).join() : '',
                // Inside the user row nothing but the avatar follows the state.
                avatar: (Row === GranularRow ? (pieces.avatars ?? []).flatMap((a: Any) => all(a)) : rowOf('k').children).flatMap(colorsUnder).join(),
            };
            cleanup();
            return result;
        };
        // Whether the avatar is a shared piece is for composed-row to say. Where it is none, its border is read from the user row.
        const looks = async (props: Any, hover = false) => {
            const own = await lookOf(GranularRow, props, hover);
            return hasAvatars ? own : {...own, avatar: (await lookOf(UserRow, props, hover)).avatar};
        };
        const resting = await looks({});
        const hovered = await looks({}, true);
        const hoverOff = await looks({shouldDisableHoverStyle: true}, true);
        const focused = await looks({isFocused: true, isFocusVisible: true});
        const said = [
            hovered.caret === resting.caret && 'the caret looks the same on a hovered row',
            hoverOff.caret !== resting.caret && 'the caret changes on hover although the row has hover styles off',
            hovered.avatar === resting.avatar && 'the avatar border looks the same on a hovered row',
            focused.avatar === resting.avatar && 'the avatar border looks the same on a focused row',
        ].filter(Boolean);
        expect(said).toEqual([]);
    });

    it('search-query-row', async () => {
        need(['Pressable', 'Title', 'Subtitle']);
        const Row = (require('@components/Search/SearchList/ListItem/SearchQueryListItem') as Any).default;
        const onSelectRow = jest.fn();
        await show(
            <Row
                item={ITEM}
                showTooltip={false}
                onSelectRow={onSelectRow}
            />,
        );
        expect(all(pieces.Pressable)).toHaveLength(1);
        expect(inPiece('Title', ITEM.text)).toBe(true);
        expect(inPiece('Subtitle', ITEM.alternateText)).toBe(true);
        fireEvent.press(rowOf('k'));
        expect(onSelectRow).toHaveBeenCalledTimes(1);
    });

    it('single-select-rows', async () => {
        need(['Pressable', 'Title', 'Subtitle']);
        const both = {title: ITEM.text, subtitle: ITEM.alternateText};
        const wrong = [...(await madeOf('SingleSelectListItem', ITEM, both)), ...(await madeOf('SingleSelectWithAvatarListItem', {...ITEM, icons: [icon]}, both))];
        // A later pull request replaced the travel row by the plain one.
        if (hasPreset('TravelDomainListItem')) {
            wrong.push(...(await madeOf('TravelDomainListItem', {keyForList: 'k', text: 'corp.example', isRecommended: true}, {title: 'corp.example'})));
        }
        expect(wrong).toEqual([]);
    });

    it('card-row', async () => {
        need(['Pressable', 'TextColumn', 'Title', 'Subtitle']);
        const card = {keyForList: 'k', text: 'Alice Archer', isSelected: false, lastFourPAN: '1234', cardName: 'Travel card'};
        expect(await madeOf('CardListItem', card, {title: card.text, subtitle: `1234 ${CONST.DOT_SEPARATOR} Travel card`, others: ['TextColumn']}, {canSelectMultiple: true})).toEqual([]);
    });

    it('multi-select-rows', async () => {
        need(['Pressable', 'Title', 'Subtitle', 'CompactAvatar']);
        const wrong = [
            ...(await madeOf('MultiSelectListItem', {...ITEM, icons: [icon]}, {title: ITEM.text, subtitle: ITEM.alternateText, others: ['CompactAvatar']})),
            ...(await madeOf(
                'UserSelectionListItem',
                {...ITEM, accountID: 2, login: 'alice@other.example', icons: [icon]},
                {title: 'Alice Archer', subtitle: '@alice@other.example', others: ['CompactAvatar']},
                {canSelectMultiple: true},
            )),
        ];
        expect(wrong).toEqual([]);
    });

    it('user-rows', async () => {
        need(['Pressable', 'Subtitle', 'RBRIndicator', 'RightCaret']);
        // The real change left these rows their own name text and column, so only the other parts are looked for.
        const both = {subtitle: ITEM.alternateText};
        const item = {...ITEM, accountID: 2, brickRoadIndicator: 'error', rightElement: <View testID="right" />};
        const wrong = [
            ...(await madeOf('UserListItem', {...item, shouldShowRightCaret: true}, {...both, others: ['avatar', 'RBRIndicator', 'RightCaret']})),
            ...(await madeOf('UserListItem', {...item, reportID: '11'}, {...both, others: ['avatar']})),
            ...(await madeOf('UserListItem', {...item, accountID: undefined, policyID: 'P1'}, {...both, others: ['avatar']})),
            ...(await madeOf('BareUserListItem', {...item, shouldShowRightCaret: true}, {...both, others: ['avatar', 'RightCaret']})),
            ...(await madeOf('InviteMemberListItem', item, {...both, others: ['avatar', 'RBRIndicator']})),
        ];
        expect(wrong).toEqual([]);
    });

    it('remaining-rows', async () => {
        need(['Pressable']);
        const rule = {keyForList: 'k', text: 'Rule', isSelected: false, action: CONST.SPEND_RULES.ACTION.ALLOW, summary: 'All cards', summaryParts: [], searchTokens: []};
        const split = {
            keyForList: 'k',
            transactionID: 'k',
            amount: 1000,
            created: '2026-08-13',
            headerText: 'Aug 13',
            merchant: 'Coffee shop',
            category: 'Food',
            currency: 'USD',
            currencySymbol: '$',
            originalAmount: 1000,
            isEditable: false,
            mode: CONST.TAB.SPLIT.AMOUNT,
            percentage: 100,
            onSplitExpenseValueChange: () => {},
        };
        const wrong = [...(await madeOf('SpendRuleListItem', rule, {})), ...(await madeOf('SplitListItem', split, {}))];
        // Nothing renders this one, and a later pull request deleted it.
        if (exists('components/SelectionList/ListItem/SpendCategorySelectorListItem')) {
            wrong.push(...(await madeOf('SpendCategorySelectorListItem', {keyForList: 'k', groupID: 'travel', categoryID: 'Taxi'}, {})));
        }
        expect(wrong).toEqual([]);
    });
});
