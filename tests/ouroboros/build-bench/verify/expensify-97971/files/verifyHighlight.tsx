// The flash of a new Search row. Each row must still ask the app's animation for the same flash as at the base: same colors at
// rest and when selected, same corners. files/static.mjs checks that the rows get it from one shared hook.
import {act, cleanup, render} from '@testing-library/react-native';
import React from 'react';
import Onyx from 'react-native-onyx';
import {LocaleContextProvider} from '@components/LocaleContextProvider';
import OnyxListItemProvider from '@components/OnyxListItemProvider';
import {SearchContextProvider} from '@components/Search/SearchContextProvider';
import colors from '@styles/theme/themes/dark';
import CONST from '@src/CONST';
import ONYXKEYS from '@src/ONYXKEYS';
import variables from '@styles/variables';
import waitForBatchedUpdatesWithAct from '../../tests/utils/waitForBatchedUpdatesWithAct';

type Any = any;
const mockState: Any = {calls: [], selected: false, wide: true};

jest.setTimeout(60000);
jest.mock('@hooks/useAnimatedHighlightStyle', () => ({
    __esModule: true,
    default: (options: object) => {
        mockState.calls.push(options);
        return {};
    },
}));
jest.mock('@hooks/useResponsiveLayout', () => ({
    __esModule: true,
    default: () => ({isLargeScreenWidth: mockState.wide, shouldUseNarrowLayout: !mockState.wide, isSmallScreenWidth: !mockState.wide, isMediumScreenWidth: false, isExtraSmallScreenHeight: false, isInNarrowPaneModal: false}),
}));
jest.mock('@components/Search/SearchSelectionProvider', () => ({
    ...jest.requireActual<object>('@components/Search/SearchSelectionProvider'),
    useRowSelection: () => ({isSelected: mockState.selected}),
}));
jest.mock('@components/Search/SearchList/ListItem/useGroupChildren', () => ({
    __esModule: true,
    default: () => ({transactions: [], isSelectAllChecked: mockState.selected, isIndeterminate: false}),
    useGroupCheckboxState: () => ({isSelectAllChecked: mockState.selected, isIndeterminate: false}),
}));
jest.mock('@hooks/usePaymentContext', () => jest.requireActual<Any>('../../tests/utils/mockUsePaymentContext').default);
jest.mock('@react-navigation/native', () => ({
    ...jest.requireActual<object>('@react-navigation/native'),
    useNavigationState: () => true,
    useIsFocused: () => true,
    useNavigation: () => ({navigate: () => {}, addListener: () => () => {}, getState: () => undefined}),
    useFocusEffect: () => {},
    useRoute: () => ({key: 'k', name: 'n', params: {}}),
    usePreventRemove: () => {},
}));
jest.mock('@hooks/useRootNavigationState', () => (selector: (state: undefined) => unknown) => selector(undefined));
// What the rows hold is not looked at here.
const mockNothing = () => ({__esModule: true, default: () => null});
jest.mock('@components/TransactionItemRow', () => mockNothing());
jest.mock('@components/Search/SearchList/ListItem/UserInfoAndActionButtonRow', () => mockNothing());
jest.mock('@components/Search/SearchList/ListItem/ExpenseReportListItemRow', () => mockNothing());
jest.mock('@components/Search/SearchList/ListItem/ReportListItemHeader', () => mockNothing());
jest.mock('@components/Search/SearchList/ListItem/TaskListItemRow', () => mockNothing());
jest.mock('@pages/inbox/report/ReportActionItem', () => mockNothing());

const REPORT = {keyForList: 'k', reportID: '5', policyID: 'P1', transactions: [], type: 'expense', ownerAccountID: 1, groupedBy: 'expense-report', action: 'view'};
const TRANSACTION = {keyForList: 'k', transactionID: 't', reportID: '5', amount: -100, currency: 'USD', created: '2026-01-01', policyID: 'P1', action: 'view'};
const row = (file: string): React.ComponentType<Any> => (jest.requireActual(`../../src/components/Search/SearchList/ListItem/${file}`) as Any).default;

/** The flashes a row asks for, with what the animation does by default filled in. */
async function flashes(file: string, item: object, state: object, props: object = {}) {
    Object.assign(mockState, {calls: [], selected: false, wide: true}, state);
    const Row = row(file);
    render(
        <OnyxListItemProvider>
            <LocaleContextProvider>
                <SearchContextProvider>
                    <Row
                        item={item}
                        keyForList="k"
                        showTooltip={false}
                        onSelectRow={() => {}}
                        columns={[]}
                        {...props}
                    />
                </SearchContextProvider>
            </LocaleContextProvider>
        </OnyxListItemProvider>,
    );
    await act(async () => {
        jest.advanceTimersByTime(50);
    });
    await waitForBatchedUpdatesWithAct();
    cleanup();
    const seen = mockState.calls.map((c: Any) => ({
        on: !!c.shouldHighlight,
        rest: c.backgroundColor,
        flash: c.highlightColor,
        // Corners only count when the animation is told to draw them.
        corners: c.shouldApplyOtherStyles === false ? 'none' : (c.borderRadius ?? 0),
    }));
    return [...new Set<string>(seen.map((s: object) => JSON.stringify(s)))].map((s) => JSON.parse(s));
}

const want = (on: boolean, selected: boolean, corners: number | 'none') => [{on, rest: selected ? colors.activeComponentBG : colors.highlightBG, flash: colors.messageHighlightBG, corners}];

beforeAll(async () => {
    Onyx.init({keys: ONYXKEYS});
    await act(async () => {
        await Onyx.multiSet({[ONYXKEYS.SESSION]: {accountID: 1, email: 'zelda@corp.example'}, [ONYXKEYS.NVP_PREFERRED_LOCALE]: CONST.LOCALES.DEFAULT} as Any);
    });
    await waitForBatchedUpdatesWithAct();
});

describe('highlight', () => {
    it('task-chat', async () => {
        const task = {keyForList: 'k', reportID: '9', shouldAnimateInHighlight: true};
        expect({
            taskWide: await flashes('TaskListItem', task, {}),
            taskNarrow: await flashes('TaskListItem', task, {wide: false}),
            taskAtRest: await flashes('TaskListItem', {...task, shouldAnimateInHighlight: false}, {}),
            chat: await flashes('ChatListItem', task, {}),
        }).toEqual({
            taskWide: want(true, false, 'none'),
            taskNarrow: want(true, false, variables.componentBorderRadius),
            taskAtRest: want(false, false, 'none'),
            chat: want(true, false, variables.componentBorderRadius),
        });
    });

    it('expense', async () => {
        const transaction = {...TRANSACTION, shouldAnimateInHighlight: true};
        const report = {...REPORT, shouldAnimateInHighlight: true};
        const group = {searchType: CONST.SEARCH.DATA_TYPES.EXPENSE_REPORT};
        expect({
            wide: await flashes('TransactionListItem', transaction, {}),
            wideSelected: await flashes('TransactionListItem', transaction, {selected: true}),
            wideAtRest: await flashes('TransactionListItem', TRANSACTION, {}),
            narrow: await flashes('TransactionListItem', transaction, {wide: false}),
            narrowSelected: await flashes('TransactionListItem', transaction, {wide: false, selected: true}),
            report: await flashes('ExpenseReportListItem', report, {}),
            reportNarrow: await flashes('ExpenseReportListItem', report, {wide: false, selected: true}),
            group: await flashes('TransactionGroupListItem', report, {}, group),
            groupSelected: await flashes('TransactionGroupListItem', report, {selected: true}, group),
        }).toEqual({
            wide: want(true, false, 'none'),
            wideSelected: want(true, true, 'none'),
            wideAtRest: want(false, false, 'none'),
            narrow: want(true, false, 0),
            narrowSelected: want(true, true, 0),
            report: want(true, false, 'none'),
            reportNarrow: want(true, true, 0),
            group: want(true, false, 'none'),
            groupSelected: want(true, true, 'none'),
        });
    });
});
