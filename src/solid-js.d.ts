// Minimal ambient declaration for host-provided `solid-js` in `./gui-experimental`
// so `npm run typecheck` and `npm run typecheck:gui` succeed without adding `solid-js`
// to `devDependencies`.
declare module "solid-js" {
  export type Accessor<T> = () => T;
  export type Component<P = Record<string, never>> = (props: P) => JSX.Element;
  export namespace JSX {
    export type Element = any;
  }
  export function createComponent<T>(Comp: (props: T) => any, props: T): JSX.Element;
}
