# Using motion to operate Runner

Three problems can look alike. **Visual identity** helps when two products look interchangeable. **Motion design** helps when a change of state is hard to follow. **Direct manipulation** helps when you see a failure and still have to hunt through menus to reach it. The last problem drives this design. Every view needs a short path from observation to action.

## Design vocabulary, in priority order

| Technique and reference | Meaning for Runner | What to ask for |
|---|---|---|
| 1. [Interaction to Next Paint](https://web.dev/articles/inp) | INP measures how soon a browser can show the result of a user action across a visit. | Check the slowest searches, jumps and filter changes during a log burst. |
| 2. [Orthographic projection](https://threejs.org/docs/pages/OrthographicCamera.html) | Equal quantities stay equal in screen space regardless of depth. | Compare elapsed times with a fixed camera and exact text labels. |
| 3. [Indeterminate progress](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/progress) | A task can be known to be running while its total work remains unknown. | Leave the percentage blank until there is a denominator. |
| 4. [On-demand rendering](https://r3f.docs.pmnd.rs/advanced/scaling-performance) | A scene draws when it changes and rests between updates. | Stop requesting frames when focus and values settle. |
| 5. [OffscreenCanvas](https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvas) | A worker can draw the chart while the main thread handles input. | Keep log scrolling and Stop usable during graphics startup. |
| 6. [Reduced motion](https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion) | Users can ask the browser to reduce nonessential movement. | Apply selection and progress changes immediately when requested. |
| 7. [Instancing](https://threejs.org/docs/pages/InstancedMesh.html) | Many copies of a shape can share one draw call. | Draw task levels and worker results in batches. |
| 8. [Intersection Observer](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API) | The browser reports when a display enters or leaves the viewport. | Skip graphics work on views the operator cannot see. |
| 9. [Animation frames](https://developer.mozilla.org/en-US/docs/Web/API/window/requestAnimationFrame) | A callback runs before a browser repaint. | Batch arriving events and retain the reader's scroll position. |

## Patterns from adjacent fields

- Scientific visualization contributes orthographic projection and a fixed scale per measure. Equal heights need comparable units. Duration and throughput belong in separate views.
- Real-time graphics contributes instancing and on-demand rendering. An operator console can stay still between observations. It has no scene to advance continuously.
- Accessible interface design contributes reduced motion and keyboard navigation. A color change or an animation alone cannot carry the meaning of a failure.

## Operating brief

Make the data itself navigable. Let an operator select a task for review, inspect the slowest stage, isolate failed workers and jump to the matching evidence. Keep every action available while graphics load or when WebGL is unavailable. Preserve the selected source across navigation, retain exact values beside each projection and never use a chart interaction to bypass run confirmation.
