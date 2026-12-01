import type { PluginHostProps } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import { Pressable, Text, View } from 'react-native';

/** 「额度恢复后自动继续」勾选框。消息卡片和输入框上方标签的弹出层共用，两处读写同一份会话选择。 */
export function AutoResumeToggle({ theme, enabled, saving, onToggle }: { theme: PluginHostProps['theme']; enabled: boolean; saving: boolean; onToggle(): void }) {
  return <Pressable
    accessibilityRole="checkbox"
    accessibilityLabel="额度恢复后自动继续"
    accessibilityState={{ checked: enabled, disabled: saving }}
    disabled={saving}
    hitSlop={8}
    onPress={onToggle}
    style={{ flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'flex-start' }}
  >
    <View style={{ width: 16, height: 16, borderRadius: 4, borderWidth: 1, alignItems: 'center', justifyContent: 'center', borderColor: enabled ? theme.colors.accent : theme.colors.border, backgroundColor: enabled ? theme.colors.accent : 'transparent' }}>
      {enabled && <Icon name="Check" size={12} color={theme.colors.accentForeground} />}
    </View>
    <Text style={{ color: theme.colors.foreground, fontWeight: '600' }}>额度恢复后自动继续</Text>
  </Pressable>;
}
