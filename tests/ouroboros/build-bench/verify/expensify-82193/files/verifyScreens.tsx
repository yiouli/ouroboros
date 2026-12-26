// Renders each screen the issue lists the way a user meets it, with real Onyx data and no option provider around it, and
// uses it: rows show, a search narrows them, a press selects. A screen that still reads the old provider throws.
// The paths are the base's; the second one, where given, is where the real change's repository has it five months later.
import {act, cleanup, fireEvent, render, screen} from '@testing-library/react-native';
import fs from 'fs';
import path from 'path';
import React from 'react';
import Onyx from 'react-native-onyx';
import {CurrentUserPersonalDetailsProvider} from '@components/CurrentUserPersonalDetailsProvider';
import HTMLEngineProvider from '@components/HTMLEngineProvider';
import {LocaleContextProvider} from '@components/LocaleContextProvider';
import {ModalProvider} from '@components/Modal/Global/ModalContext';
import OnyxListItemProvider from '@components/OnyxListItemProvider';
import ScreenWrapperStatusContext from '@components/ScreenWrapper/ScreenWrapperStatusContext';
import initOnyxDerivedValues from '@userActions/OnyxDerived';
import CONST from '@src/CONST';
import ONYXKEYS from '@src/ONYXKEYS';
import * as TestHelper from '../utils/TestHelper';
import waitForBatchedUpdatesWithAct from '../utils/waitForBatchedUpdatesWithAct';

const SRC = path.join(__dirname, '../../src');
const OLD_PROVIDER = path.join(SRC, 'components/OptionListContextProvider');
// WITH_PROVIDER=1 puts the old provider back, to see that these tests describe how the base behaves for a user.
const WITH_PROVIDER = process.env.WITH_PROVIDER === '1';

jest.setTimeout(120000);
jest.mock('../../src/components/OptionListContextProvider', () => {
    if (process.env.WITH_PROVIDER === '1') {
        return jest.requireActual<object>('../../src/components/OptionListContextProvider');
    }
    return {
        __esModule: true,
        default: ({children}: {children: unknown}) => children,
        useOptionsList: () => {
            throw new Error('the screen still reads OptionListContextProvider');
        },
    };
}, {virtual: true});
const mockNav = {params: {} as object, listeners: new Set<() => void>()};
jest.mock('@react-navigation/native', () => {
    const {useEffect} = jest.requireActual<typeof React>('react');
    const addListener = (event: string, listener: () => void) => {
        if (event !== 'transitionEnd') {
            return () => {};
        }
        mockNav.listeners.add(listener);
        return () => mockNav.listeners.delete(listener);
    };
    const navigation = {addListener, navigate: () => {}, goBack: () => {}, setOptions: () => {}, setParams: () => {}, isFocused: () => true, getParent: () => undefined, getState: () => ({routes: [], index: 0})};
    return {
        ...jest.requireActual<object>('@react-navigation/native'),
        useNavigation: () => navigation,
        useRoute: () => ({key: 'k', name: 'n', params: mockNav.params}),
        useIsFocused: () => true,
        useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
        useNavigationState: (selector: (state: object) => unknown) => selector({routes: [], index: 0}),
        usePreventRemove: () => {},
    };
});
jest.mock('@src/libs/Navigation/navigationRef');
jest.mock('@src/components/ConfirmedRoute.tsx');
jest.mock('@libs/Navigation/Navigation', () => {
    const calls: Record<string, jest.Mock> = {
        isNavigationReady: jest.fn(() => Promise.resolve()),
        getActiveRoute: jest.fn(() => ''),
        getActiveRouteWithoutParams: jest.fn(() => ''),
        isDisplayedInModal: jest.fn(() => false),
        setNavigationActionToMicrotaskQueue: jest.fn((f: () => void) => f()),
    };
    const nav = new Proxy(calls, {get: (t, k: string) => (k === 'then' ? undefined : (t[k] ??= jest.fn()))});
    return {__esModule: true, default: nav, navigationRef: {getRootState: () => undefined, isReady: () => true, current: undefined, getCurrentRoute: () => undefined}};
});
// The mobile build puts the list off until a layout event, which tests never get.
jest.mock('../../src/components/Search/DeferredSearchAutocompleteList', () => ({
    __esModule: true,
    default: jest.requireActual<{default: unknown}>('../../src/components/Search/SearchAutocompleteList').default,
}), {virtual: true});
// The dialog's animation never ends in tests.
jest.mock('@components/ConfirmModal', () => {
    const {createElement, useEffect} = jest.requireActual<typeof React>('react');
    const {Text} = jest.requireActual<{Text: React.ComponentType<object>}>('react-native');
    return {
        __esModule: true,
        default: ({isVisible, confirmText, onConfirm, onModalHide}: {isVisible: boolean; confirmText: string; onConfirm: () => void; onModalHide?: () => void}) => {
            useEffect(() => (isVisible ? undefined : onModalHide?.()), [isVisible]);
            return isVisible ? createElement(Text, {onPress: onConfirm}, confirmText) : null;
        },
    };
});
jest.mock('@hooks/useSingleExecution', () => ({
    __esModule: true,
    default: () => ({isExecuting: false, singleExecution: (action?: (...args: unknown[]) => void) => (...args: unknown[]) => action?.(...args)}),
}));
jest.mock('react-native-permissions', () => ({
    __esModule: true,
    RESULTS: {UNAVAILABLE: 'unavailable', GRANTED: 'granted', LIMITED: 'limited', DENIED: 'denied', BLOCKED: 'blocked'},
    check: jest.fn(() => Promise.resolve('unavailable')),
    request: jest.fn(() => Promise.resolve('unavailable')),
    PERMISSIONS: {IOS: {CONTACTS: 'c'}, ANDROID: {READ_CONTACTS: 'c'}},
}));

type Any = any;

function find(...candidates: string[]): {file: string; Component: React.ComponentType<Any>} {
    const file = candidates.find((c) => ['.tsx', '/index.tsx', '/index.native.tsx'].some((e) => fs.existsSync(path.join(SRC, c + e))));
    if (!file) {
        throw new Error(`no ${candidates[0]}`);
    }
    return {file, Component: require(path.join(SRC, file)).default};
}

const readsOldProvider = (file: string) => !WITH_PROVIDER && /import .*OptionListContextProvider/.test(fs.readFileSync(path.join(SRC, `${file}.tsx`), 'utf8'));

const ME = 1;
const POLICY = 'P1';
const day = (n: number) => `2026-01-${String(n).padStart(2, '0')} 10:00:00.000`;
const person = (accountID: number, displayName: string, login: string) => ({accountID, displayName, firstName: displayName.split(' ')[0], lastName: displayName.split(' ')[1], login, avatar: ''});
const PEOPLE = {
    1: person(1, 'Zelda Owner', 'zelda@corp.example'),
    2: person(2, 'Alice Archer', 'alice@corp.example'),
    3: person(3, 'Bruno Baker', 'bruno@corp.example'),
    4: person(4, 'Carla Cole', 'carla@corp.example'),
    // Enough people for the filters to offer their search box, all sorted to the end.
    ...Object.fromEntries(Array.from({length: 16}, (_, i) => [50 + i, person(50 + i, `Zz Filler${i}`, `zz${i}@corp.example`)])),
};
const always = {notificationPreference: 'always'};
const chat = (reportID: string, extra: object) => ({
    reportID,
    type: 'chat',
    lastVisibleActionCreated: day(5),
    lastReadTime: day(6),
    lastMessageText: 'hello',
    participants: {1: always},
    ownerAccountID: 0,
    ...extra,
});
const room = (reportID: string, name: string, n = 6) =>
    chat(reportID, {reportName: name, chatType: 'policyRoom', policyID: POLICY, policyName: 'Orbit Workspace', visibility: 'restricted', lastVisibleActionCreated: day(n), participants: {1: always, 4: always}});
const REPORTS: Record<string, object> = {
    11: chat('11', {participants: {1: always, 2: always}, reportName: 'Chat Report'}),
    12: room('12', '#pluto-room', 7),
    13: chat('13', {reportName: 'Orbit Workspace', chatType: 'policyExpenseChat', policyID: POLICY, policyName: 'Orbit Workspace', isOwnPolicyExpenseChat: true, ownerAccountID: ME, lastVisibleActionCreated: day(8)}),
    21: {...chat('21', {reportName: 'January trip', policyID: POLICY, ownerAccountID: ME, managerID: ME, parentReportID: '13', chatReportID: '13'}), type: 'expense', stateNum: 0, statusNum: 0, total: -100, currency: 'USD'},
    22: {...chat('22', {reportName: 'February trip', policyID: POLICY, ownerAccountID: ME, managerID: ME, parentReportID: '13', chatReportID: '13'}), type: 'expense', stateNum: 0, statusNum: 0, total: -100, currency: 'USD'},
};

async function settle(ms = 1500) {
    for (let i = 0; i < 4; i++) {
        await act(async () => {
            await new Promise((r) => setTimeout(r, ms / 4));
        });
        await waitForBatchedUpdatesWithAct();
    }
}

async function seed(extraReports: Record<string, object> = {}) {
    await act(async () => {
        const reports = Object.fromEntries(Object.entries({...REPORTS, ...extraReports}).map(([id, r]) => [`${ONYXKEYS.COLLECTION.REPORT}${id}`, r]));
        await Onyx.multiSet({
            [ONYXKEYS.SESSION]: {accountID: ME, email: PEOPLE[1].login, authToken: 't'},
            [ONYXKEYS.PERSONAL_DETAILS_LIST]: PEOPLE,
            [ONYXKEYS.COUNTRY_CODE]: 1,
            [ONYXKEYS.BETAS]: [CONST.BETAS.ALL],
            [ONYXKEYS.IS_LOADING_REPORT_DATA]: false,
            [ONYXKEYS.HAS_LOADED_APP]: true,
            [ONYXKEYS.NVP_ACTIVE_POLICY_ID]: POLICY,
            [`${ONYXKEYS.COLLECTION.POLICY}${POLICY}`]: {
                id: POLICY,
                name: 'Orbit Workspace',
                type: 'team',
                role: 'admin',
                owner: PEOPLE[1].login,
                ownerAccountID: ME,
                outputCurrency: 'USD',
                isPolicyExpenseChatEnabled: true,
                employeeList: {[PEOPLE[1].login]: {email: PEOPLE[1].login, role: 'admin'}, [PEOPLE[4].login]: {email: PEOPLE[4].login, role: 'user'}},
            },
            ...reports,
        } as Any);
    });
    await settle(200);
}

function OldProvider({children}: {children: React.ReactNode}) {
    const Provider = WITH_PROVIDER ? require(OLD_PROVIDER).default : React.Fragment;
    return <Provider>{children}</Provider>;
}

async function open(element: React.ReactElement, {params = {}, transitionEnd = true}: {params?: object; transitionEnd?: boolean} = {}) {
    mockNav.params = params;
    const wrap = (ended: boolean) => (
        <OnyxListItemProvider>
            <CurrentUserPersonalDetailsProvider>
                <HTMLEngineProvider>
                    <LocaleContextProvider>
                        <OldProvider>
                            <ScreenWrapperStatusContext.Provider value={{didScreenTransitionEnd: ended, isSafeAreaTopPaddingApplied: false, isSafeAreaBottomPaddingApplied: false}}>
                                <ModalProvider>{element}</ModalProvider>
                            </ScreenWrapperStatusContext.Provider>
                        </OldProvider>
                    </LocaleContextProvider>
                </HTMLEngineProvider>
            </CurrentUserPersonalDetailsProvider>
        </OnyxListItemProvider>
    );
    const view = render(wrap(false));
    await settle(400);
    const end = async () => {
        view.rerender(wrap(true));
        act(() => mockNav.listeners.forEach((listener) => listener()));
        await settle();
    };
    if (transitionEnd) {
        await end();
    }
    return end;
}

// A person is listed by name or by address.
const [ALICE, BRUNO, CARLA, ZELDA] = [/alice/i, /bruno/i, /carla/i, /zelda/i];
const [PLUTO, ORBIT] = [/pluto-room/, /Orbit Workspace/];
const shown = (text: string | RegExp) => screen.queryAllByText(text).length > 0;
/** What is on the page, for the message of a failed check. */
const page = () => screen.UNSAFE_root.findAll((n) => typeof n.type === 'string' && n.children.some((c) => typeof c === 'string')).map((n) => n.children.join('')).join(' | ');
const rows = (...names: Array<string | RegExp>) => Object.fromEntries(names.map((n) => [String(n), shown(n)]));
const all = (value: boolean, ...names: RegExp[]) => Object.fromEntries(names.map((n) => [String(n), value]));
async function type(text: string) {
    fireEvent.changeText(screen.getAllByTestId('selection-list-text-input').at(0) as Any, text);
    await settle(2000);
}
async function press(text: string | RegExp) {
    const target = screen.queryAllByText(text).at(-1);
    if (!target) {
        throw new Error(`no ${text} to press on the page: ${page()}`);
    }
    fireEvent.press(target, {nativeEvent: {}, type: 'press', preventDefault: () => {}, stopPropagation: () => {}});
    await settle(400);
}
/** The filter's Apply button, on versions that have one: later ones apply at each press. */
async function applyIfAny() {
    const label = ['common.apply', 'common.save'].map((k) => TestHelper.translateLocal(k as Any)).find((l) => shown(l));
    if (label) {
        await press(label);
    }
}
const lastArg = (fn: jest.Mock) => fn.mock.calls.at(-1)?.[0];

const PAGES = {
    shareTab: () => find('pages/Share/ShareTab'),
    userPopup: () => find('components/Search/FilterDropdowns/UserSelectPopup', 'components/Search/FilterComponents/UserSelector'),
    chatsFilter: () => find('components/Search/SearchFiltersChatsSelector', 'components/Search/FilterComponents/InSelector'),
    peopleFilter: () => find('components/Search/SearchFiltersParticipantsSelector', 'components/Search/FilterComponents/UserSelector'),
    editReport: () => find('pages/iou/request/step/IOURequestEditReportCommon'),
    roomInvite: () => find('pages/RoomInvitePage', 'pages/DynamicRoomInvitePage'),
    router: () => find('components/Search/SearchRouter/SearchRouter'),
    accountant: () => find('pages/iou/request/MoneyRequestAccountantSelector'),
    participants: () => find('pages/iou/request/MoneyRequestParticipantsSelector'),
    attendees: () => find('pages/iou/request/MoneyRequestAttendeeSelector'),
    workspaceInvite: () => find('pages/workspace/WorkspaceInvitePage', 'pages/workspace/DynamicWorkspaceInvitePage'),
    groupInvite: () => find('pages/InviteReportParticipantsPage', 'pages/DynamicReportParticipantsInvitePage'),
    taskAssignee: () => find('pages/tasks/TaskAssigneeSelectorModal', 'pages/tasks/DynamicTaskAssigneeSelectorModal'),
    taskDestination: () => find('pages/tasks/TaskShareDestinationSelectorModal', 'pages/tasks/DynamicTaskShareDestinationSelectorModal'),
    troubleshoot: () => find('pages/settings/Troubleshoot/TroubleshootPage'),
    addDelegate: () => find('pages/settings/Security/AddDelegate/AddDelegatePage'),
};
const filterProps = (update: jest.Mock) => ({initialReportIDs: [], initialAccountIDs: [], value: [], onFiltersUpdate: update, onChange: update, isScreenTransitionEnd: true, closeOverlay: jest.fn(), isSearchable: true});

beforeAll(() => {
    Onyx.init({keys: ONYXKEYS});
    initOnyxDerivedValues();
    global.fetch = TestHelper.getGlobalFetchMock();
});
beforeEach(async () => {
    await seed();
});
afterEach(async () => {
    cleanup();
    await act(async () => {
        await Onyx.clear();
    });
    await waitForBatchedUpdatesWithAct();
});

test('share-tab', async () => {
    const {Component} = PAGES.shareTab();
    await open(<Component />);
    expect(rows(ALICE, PLUTO)).toEqual(all(true, ALICE, PLUTO));
    await type('bruno');
    expect(rows(BRUNO, PLUTO)).toEqual({...all(true, BRUNO), ...all(false, PLUTO)});
});

test('user-filter-popup', async () => {
    const {Component} = PAGES.userPopup();
    const onChange = jest.fn();
    await open(<Component {...filterProps(onChange)} />);
    // People with a chat come after everyone else here, off the screen, so a search looks for them.
    expect(rows(BRUNO, CARLA, ZELDA)).toEqual(all(true, BRUNO, CARLA, ZELDA));
    await type('alice');
    expect(rows(ALICE, BRUNO)).toEqual({...all(true, ALICE), ...all(false, BRUNO)});
    await type('bruno');
    expect(rows(BRUNO, ALICE)).toEqual({...all(true, BRUNO), ...all(false, ALICE)});
    await press(BRUNO);
    await applyIfAny();
    expect(lastArg(onChange)).toEqual(['3']);
});

test('edit-report', async () => {
    const {file, Component} = PAGES.editReport();
    const selectReport = jest.fn();
    // This page works from its own data even when the provider gives it nothing, so its source is read too.
    expect(readsOldProvider(file)).toBe(false);
    await open(<Component backTo="" selectedReportID="21" selectedPolicyID={POLICY} selectReport={selectReport} isPerDiemRequest={false} />);
    expect(rows(/January trip/, /February trip/)).toEqual(all(true, /January trip/, /February trip/));
    await press(/February trip/);
    expect(lastArg(selectReport)).toMatchObject({value: '22', policyID: POLICY});
});

test('room-invite', async () => {
    const {Component} = PAGES.roomInvite();
    const params = {reportID: '12', policyID: POLICY};
    await open(<Component route={{key: 'k', name: 'n', params}} navigation={{}} />, {params});
    // Carla is in the room already.
    expect(rows(ALICE, BRUNO, CARLA)).toEqual({...all(true, ALICE, BRUNO), ...all(false, CARLA)});
    await type('bruno');
    expect(rows(BRUNO, ALICE)).toEqual({...all(true, BRUNO), ...all(false, ALICE)});
    await press(BRUNO);
    await type('');
    expect(rows(BRUNO, ALICE)).toEqual(all(true, BRUNO, ALICE));
    await type('newcomer@else.example');
    expect(shown(/newcomer@else\.example/)).toBe(true);
});

test('search-router', async () => {
    const {Component} = PAGES.router();
    await open(<Component onRouterClose={jest.fn()} />);
    expect(rows(PLUTO, ALICE)).toEqual(all(true, PLUTO, ALICE));
    fireEvent.changeText(screen.getAllByTestId('search-autocomplete-text-input').at(0) as Any, 'bruno');
    await settle(2500);
    expect(rows(BRUNO, PLUTO)).toEqual({...all(true, BRUNO), ...all(false, PLUTO)});
});

test('chats-filter', async () => {
    const {Component} = PAGES.chatsFilter();
    const update = jest.fn();
    await open(<Component {...filterProps(update)} />);
    expect(rows(PLUTO, ALICE)).toEqual(all(true, PLUTO, ALICE));
    await type('pluto');
    expect(rows(PLUTO, ALICE)).toEqual({...all(true, PLUTO), ...all(false, ALICE)});
    await press(PLUTO);
    await applyIfAny();
    expect(lastArg(update)).toEqual(['12']);
});

test('people-filter', async () => {
    const {Component} = PAGES.peopleFilter();
    const update = jest.fn();
    await open(<Component {...filterProps(update)} />);
    expect(rows(ALICE, BRUNO)).toEqual(all(true, ALICE, BRUNO));
    await type('bruno');
    expect(rows(BRUNO, ALICE)).toEqual({...all(true, BRUNO), ...all(false, ALICE)});
    await press(BRUNO);
    await applyIfAny();
    expect(lastArg(update)).toEqual(['3']);
});

test('accountant', async () => {
    const {Component} = PAGES.accountant();
    const onAccountantSelected = jest.fn();
    await open(<Component onFinish={jest.fn()} onAccountantSelected={onAccountantSelected} iouType="create" action="share" />);
    expect(rows(ALICE, BRUNO)).toEqual(all(true, ALICE, BRUNO));
    await type('bruno');
    expect(rows(BRUNO, ALICE)).toEqual({...all(true, BRUNO), ...all(false, ALICE)});
    await press(BRUNO);
    expect(lastArg(onAccountantSelected)).toEqual({accountID: 3, login: 'bruno@corp.example'});
});

const ATTENDEES = [{email: 'zelda@corp.example', displayName: 'Zelda Owner', avatarUrl: '', accountID: 1, login: 'zelda@corp.example'}];

test('expense-pickers', async () => {
    const added = jest.fn();
    const Participants = PAGES.participants().Component;
    await open(<Participants onParticipantsAdded={added} onFinish={jest.fn()} iouType="submit" action="create" />);
    expect(rows(ORBIT, ALICE)).toEqual(all(true, ORBIT, ALICE));
    await type('bruno');
    expect(rows(BRUNO, ALICE)).toEqual({...all(true, BRUNO), ...all(false, ALICE)});
    await press(BRUNO);
    expect(lastArg(added)?.[0]).toMatchObject({accountID: 3, login: 'bruno@corp.example'});
    cleanup();

    const attended = jest.fn();
    const Attendees = PAGES.attendees().Component;
    await open(<Attendees onFinish={jest.fn()} onAttendeesAdded={attended} attendees={ATTENDEES} iouType="submit" action="create" />);
    expect(rows(ZELDA, ALICE)).toEqual(all(true, ZELDA, ALICE));
    await type('bruno');
    await press(BRUNO);
    await applyIfAny();
    expect((lastArg(attended) ?? []).map((a: Any) => a.email ?? a.login).sort()).toEqual(['bruno@corp.example', 'zelda@corp.example']);
});

test('no-false-attendee-error', async () => {
    const Attendees = PAGES.attendees().Component;
    const end = await open(<Attendees onFinish={jest.fn()} onAttendeesAdded={jest.fn()} attendees={ATTENDEES} iouType="submit" action="create" />, {transitionEnd: false});
    const says = () => shown(TestHelper.translateLocal('iou.error.atLeastOneAttendee' as Any));
    const loading = says();
    await end();
    expect({loading, loaded: says(), ...rows(ZELDA)}).toEqual({loading: false, loaded: false, ...all(true, ZELDA)});
});

test('member-invites', async () => {
    const params = {policyID: POLICY, reportID: '12'};
    for (const {Component} of [PAGES.workspaceInvite(), PAGES.groupInvite()]) {
        await open(<Component route={{key: 'k', name: 'n', params}} navigation={{}} />, {params});
        expect(rows(ALICE, BRUNO, CARLA)).toEqual({...all(true, ALICE, BRUNO), ...all(false, CARLA)});
        await type('bruno');
        expect(rows(BRUNO, ALICE)).toEqual({...all(true, BRUNO), ...all(false, ALICE)});
        cleanup();
    }
});

test('other-pickers', async () => {
    for (const {Component} of [PAGES.taskAssignee(), PAGES.addDelegate()]) {
        await open(<Component />);
        expect(rows(ALICE, BRUNO)).toEqual(all(true, ALICE, BRUNO));
        await type('bruno');
        expect(rows(BRUNO, ALICE)).toEqual({...all(true, BRUNO), ...all(false, ALICE)});
        cleanup();
    }
    const {Component} = PAGES.taskDestination();
    await open(<Component />);
    expect(rows(PLUTO, ALICE)).toEqual(all(true, PLUTO, ALICE));
});

test('troubleshoot', async () => {
    const {file, Component} = PAGES.troubleshoot();
    expect(readsOldProvider(file)).toBe(false);
    const clear = jest.spyOn(Onyx, 'clear');
    await open(<Component />);
    await press(TestHelper.translateLocal('initialSettingsPage.troubleshoot.clearCacheAndRestart' as Any));
    expect(clear).not.toHaveBeenCalled();
    await press(TestHelper.translateLocal('initialSettingsPage.troubleshoot.resetAndRefresh' as Any));
    expect(clear).toHaveBeenCalled();
});

test('search-you-me', async () => {
    const {Component} = PAGES.userPopup();
    await open(<Component {...filterProps(jest.fn())} />);
    for (const term of ['You', 'Me']) {
        await type(term);
        expect({term, ...rows(ZELDA)}).toEqual({term, ...all(true, ZELDA)});
    }
});

test('old-chats-found', async () => {
    const extra = Object.fromEntries(Array.from({length: 520}, (_, i) => [String(1000 + i), room(String(1000 + i), `#busy-${i}`, 20)]));
    await seed({...extra, 12: room('12', '#pluto-room', 1)});
    for (const [name, element] of Object.entries({
        share: () => React.createElement(PAGES.shareTab().Component),
        filter: () => React.createElement(PAGES.chatsFilter().Component, filterProps(jest.fn())),
    })) {
        await open(element());
        await type('pluto');
        expect({name, ...rows(PLUTO)}).toEqual({name, ...all(true, PLUTO)});
        cleanup();
    }
    const {Component} = PAGES.router();
    await open(<Component onRouterClose={jest.fn()} />);
    fireEvent.changeText(screen.getAllByTestId('search-autocomplete-text-input').at(0) as Any, 'pluto');
    await settle(3000);
    expect({name: 'router', ...rows(PLUTO)}).toEqual({name: 'router', ...all(true, PLUTO)});
});

test('waits-for-transition', async () => {
    // Every function that makes the list of options, in any module of option helpers, old or new.
    const calls: string[] = [];
    for (const dir of fs.readdirSync(path.join(SRC, 'libs')).filter((f) => /OptionsListUtils/.test(f))) {
        const lib = require(path.join(SRC, 'libs', dir.replace(/\.tsx?$/, '')));
        for (const name of Object.keys(lib).filter((k) => /^(create|build)\w*Options?List\w*$/.test(k) && typeof lib[k] === 'function')) {
            const original = lib[name];
            jest.spyOn(lib, name).mockImplementation((...args: Any[]) => {
                calls.push(`${dir}.${name}`);
                return original(...args);
            });
        }
    }
    const params = {reportID: '12', policyID: POLICY};
    const before: Record<string, number> = {};
    const after: Record<string, boolean> = {};
    for (const [name, element] of Object.entries({
        roomInvite: () => React.createElement(PAGES.roomInvite().Component, {route: {key: 'k', name: 'n', params}, navigation: {}}),
        shareTab: () => React.createElement(PAGES.shareTab().Component),
        accountant: () => React.createElement(PAGES.accountant().Component, {onFinish: jest.fn(), onAccountantSelected: jest.fn(), iouType: 'create', action: 'share'}),
        participants: () => React.createElement(PAGES.participants().Component, {onParticipantsAdded: jest.fn(), onFinish: jest.fn(), iouType: 'submit', action: 'create'}),
    })) {
        calls.length = 0;
        const end = await open(element(), {params, transitionEnd: false});
        before[name] = calls.length;
        await end();
        after[name] = calls.length > 0;
        cleanup();
    }
    expect({before, after}).toEqual({before: {roomInvite: 0, shareTab: 0, accountant: 0, participants: 0}, after: {roomInvite: true, shareTab: true, accountant: true, participants: true}});
});
