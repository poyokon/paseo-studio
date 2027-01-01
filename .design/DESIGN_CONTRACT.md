# paseo-studio Frontend Design Contract

> Lock: `.design/design.lock.json` (`plugin-host` / `host-theme` / `host-native` / `2026.12.0`)
> Tokens: `.design/tokens.json` -> `client/ui/tokens.ts` (WCAG text `>= 4.5:1`, UI `>= 3.0:1`)
> Any model editing UI MUST follow this contract. Do not invent colors, spacing, icons, or shells.
> Active Slice: stage=`gate2` | components=`button`,`modal`,`sidebar`

## 1. Controlled Primitives & Hard Boundaries

- **Tokens (`client/ui/tokens.ts`)**: Consume semantic color, spacing, radius, and stroke tokens only; zero new raw hex/rgb literals or magic `px` values in business views.
- **Primitives (`client/ui/primitives.tsx`)**: Compose UI from controlled primitives; do not bypass shared buttons, inputs, dialogs, or banners.
- **Shells (`client/ui/shell.tsx`)**: Keep navigation chrome, header height, and breakpoints consistent across sibling panes.
- **Icons**: Use `Icon` (`host-icon`) exclusively; forbidden icon imports: `lucide-react-native`, `react-native-svg`.
- **Primary vs. Danger Separation**: Isolate destructive delete/reset actions into explicit confirmation controls with Verb+Noun labels and `busy`/`disabled` double-submit guards.
- **Typography Scale**: `small:12px`, `body:14px`, `title:16px`, `heading:20px`, `metric:28px` (`<= 4` active sizes per view).

## 2. Tier S / M / L Execution & Gate 1 Budgets

| Tier | Scope | Required Gates |
|---|---|---|
| **S** | Copy tweak, single token fix, or <= 20-line non-layout fix | `gate2_static` |
| **M** | Component, panel section, form validation, or state change | `gate1_mini, gate2_static, gate3_targeted` |
| **L** | New screen, multi-pane shell, navigation, or modal workflow | `gate1_full, gate2_static, gate3_full` |

**Gate 1 Mandatory Budgets (verify before Tier M/L UI code)**:
- Single view: `<= 1` primary CTA; `<= 4` font sizes; `<= 7` visible toolbar actions; nested bordered containers `<= 2` layers.
- Card / row: `<= 5` visible fields; `<= 2` inline actions (move overflow to menu/inspector).
- **Five-State + Cleanup Matrix**: Specify `Loading`, `Empty` (next-step CTA), `Error` (cause + retry), `Overflow` (truncate/wrap), `Disabled/ReadOnly`, plus stale state cleanup on route/search exit.

## 3. Top-5 Active Anti-Patterns (DON'T / DO)

1. **`ap-destructive-action-adjacent-to-primary`** (`P0`)
   - **DON'T**: Place danger delete/reset directly beside primary save.
   - **DO**: Isolate danger actions in ConfirmBar with Verb+Noun labels.
2. **`ap-primitive-bypass-hardcoding`** (`P0`)
   - **DON'T**: Hardcode raw hex/rgb colors, magic spacing, or raw controls.
   - **DO**: Consume semantic tokens and shared controlled primitives.
3. **`ap-adjacent-header-misalignment`** (`P1`)
   - **DON'T**: Give adjacent sidebar, main, and drawer headers mismatched heights.
   - **DO**: Share one header height token so borders align within 1px.
4. **`ap-incomplete-states-and-cross-view-leak`** (`P0`)
   - **DON'T**: Ship happy-path only or leak selection/draft across tab switches.
   - **DO**: Handle Loading/Empty/Error/Overflow/Disabled and clear stale state.
5. **`ap-responsive-media-query-inversion`** (`P0`)
   - **DON'T**: Rely only on window width or stack borders that clip narrow panes.
   - **DO**: Adapt by container width with zero horizontal overflow at 390px.

## 4. Gate 2 & Gate 3 Verification Rubric

- **Gate 2 (Static Ratchet)**: Enforce contract integrity, zero new hardcoded hex/rgb values, controlled primitive usage, and primary/danger separation in CI.
- **Gate 3 (Visual Critic)**: Capture `390x844` / `1440x900` (light + dark) in an independent critic session; pass requires **0 P0 defects** (max 2 auto-fix rounds before escalating to Gate 1):
  1. **Overflow & Alignment (P0)**: `scrollWidth <= clientWidth`, zero clipped text or colliding controls, sibling headers aligned (`<= 1px`).
  2. **Contrast & Targets (P0)**: Text `>= 4.5:1`, UI/focus `>= 3.0:1`, default hit targets `>= 44px`.
  3. **Hierarchy & States (P0/P1)**: Single primary focus, all 5 states rendered cleanly, no decorative AI-slop gradients or Glass-on-Glass stacking.
