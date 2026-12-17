/** Invented recipe: the only prompt shape the host passes to a non-stub provider. */
export const RECIPE_PROMPT = JSON.stringify({
  trigger: {kind: 'user_action', start_screen: 0},
  screens: [{url_pattern: '/find', title: 'INVENTED-TITLE', landmarks: []}],
  actions: [
    {
      kind: 'click',
      screen: 0,
      target: {
        role: null,
        name: 'INVENTED-NAME',
        nearest_interactive: {role: null, name: null, tag: null},
        locator: {css: null, tag: null},
      },
    },
  ],
  outcome: {end_screen: 0, success: true, signal: 'unknown'},
});
