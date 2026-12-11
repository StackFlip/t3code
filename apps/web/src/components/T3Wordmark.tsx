import type { SVGProps } from "react";

// Pear body with the kitty face knocked out (fill-rule evenodd). Precomputed from the
// Whiskered Kitty mark so it needs no mask, ids or raw colors.
const PEAR_KITTY_BODY = [
  // Silhouette, notched on each side where the whiskers cross the edge.
  "M512 226C444 226 396 274 392 342C388 408 364 440 318 486C282 522 264 578 264 640C264 647.62 264.4 655.15 265.07 662.59L351.66 671.08A17 17 0 0 1 366.92 689.66A17 17 0 0 1 348.34 704.92L270.72 697.31C296.59 806.65 394.74 888 512 888C629.26 888 727.41 806.65 753.28 697.31L675.66 704.92A17 17 0 0 1 657.08 689.66A17 17 0 0 1 672.34 671.08L758.93 662.59C759.6 655.15 760 647.62 760 640C760 578 742 522 706 486C660 440 636 408 632 342C628 274 580 226 512 226z",
  // Left and right eyes.
  "M434 588A44 44 0 0 1 478 632A44 44 0 0 1 434 676A44 44 0 0 1 390 632A44 44 0 0 1 434 588z",
  "M590 588A44 44 0 0 1 634 632A44 44 0 0 1 590 676A44 44 0 0 1 546 632A44 44 0 0 1 590 588z",
  // ω mouth.
  "M450 687A19 19 0 0 1 469 706C469 711.83 470.49 713.82 472.51 715.66C474.52 717.5 477.94 718.89 481.61 719.01C485.28 719.13 488.68 717.9 490.38 716.52C492.09 715.15 493 714.33 493 710A19 19 0 0 1 531 710C531 714.33 531.91 715.15 533.62 716.52C535.32 717.9 538.72 719.13 542.39 719.01C546.06 718.89 549.48 717.5 551.49 715.66C553.51 713.82 555 711.83 555 706A19 19 0 0 1 574 687A19 19 0 0 1 593 706C593 721.17 586.74 734.93 577.13 743.71C567.52 752.5 555.44 756.61 543.61 756.99C532.63 757.34 521.49 754.38 512 747.57C502.51 754.38 491.37 757.34 480.39 756.99C468.56 756.61 456.48 752.5 446.87 743.71C437.26 734.93 431 721.17 431 706A19 19 0 0 1 450 687z",
].join(" ");

/**
 * Pear Code brand mark: the Whiskered Pear Kitty, a pear whose body has a cat face
 * (`=•ω•=`: eyes, ω mouth, whisker notches) cut out. Monochrome (`currentColor`) so it
 * inherits text color; the export name is kept for import stability.
 */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="248 112 528 792" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M512 236C512 200 518 170 534 140"
        fill="none"
        stroke="currentColor"
        strokeWidth="32"
        strokeLinecap="round"
      />
      <path d="M540 186C566 138 622 112 690 122C672 174 620 206 540 186Z" fill="currentColor" />
      <path d={PEAR_KITTY_BODY} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
