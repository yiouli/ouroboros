import ListItem from '@components/SelectionList/ListItemComposed';

import React from 'react';

type Any = any;

export const pieces: Any = {
    Pressable: ListItem,
    TextColumn: ListItem.TextColumn,
    Title: ListItem.Title,
    Subtitle: ListItem.Subtitle,
    RBRIndicator: ListItem.RBRIndicator,
    RightCaret: ListItem.RightCaret,
    CompactAvatar: ListItem.CompactAvatar,
    avatars: [ListItem.ReportAvatar, ListItem.UserAvatar, ListItem.WorkspaceAvatar],
};

export function GranularRow({item, onSelectRow, isFocused, isFocusVisible, shouldDisableHoverStyle}: Any) {
    return (
        <ListItem
            item={item}
            onSelectRow={onSelectRow}
            isFocused={isFocused}
            isFocusVisible={isFocusVisible}
            shouldDisableHoverStyle={shouldDisableHoverStyle}
            shouldShowTooltip={false}
        >
            <ListItem.Row>
                <ListItem.ReportAvatar
                    reportID={item.reportID}
                    fallbackDisplayName={item.text}
                />
                <ListItem.TextColumn>
                    <ListItem.Title text={item.text} />
                    <ListItem.Subtitle text={item.alternateText} />
                </ListItem.TextColumn>
                <ListItem.RBRIndicator item={item} />
                <ListItem.RightCaret />
            </ListItem.Row>
        </ListItem>
    );
}
