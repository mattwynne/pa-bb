export const controlNames = [
  'project', 'environment', 'branch', 'changes', 'diff', 'terminal', 'permission',
  'info_project', 'info_environment', 'info_machine', 'info_directory',
  'homepage_recents',
] as const;
export type Control = typeof controlNames[number];

export const checkNames = [
  'composer_shell_missing', 'footer_missing', 'personal_project_pending',
  'project_picker_unrecognized', 'environment_picker_unrecognized', 'branch_unrecognized',
  'changes_toggle_unrecognized', 'changes_action_unrecognized', 'panel_toolbar_missing',
  'diff_tab_unrecognized', 'terminal_tab_unrecognized', 'panel_content_unrecognized',
  'git_info_row_unrecognized', 'terminal_launcher_unrecognized', 'hidden_style_missing',
  'permission_picker_unrecognized', 'permission_auto_pending', 'permission_auto_unavailable',
  'info_row_unrecognized',
  'recent_thread_route_unrecognized',
] as const;
export type Check = typeof checkNames[number];

export const surfaces = ['new_thread', 'existing_thread', 'mixed', 'no_composer'] as const;
export const visibilityStates = ['visible', 'hidden'] as const;
export type HidingReport = {
  hidden: Control[];
  failed: Check[];
  surface: typeof surfaces[number];
  visibility: typeof visibilityStates[number];
};
