import { useId } from "react";
import { saturationPreview } from "./saturationModel";

const WIDTH = 224;
const HEIGHT = 82;
const INSET = 3;

export function SaturationTransferPreview({ bank, active }: Readonly<{
  bank: readonly number[] | null;
  active: boolean;
}>) {
  const title = useId();
  if (!bank) {
    return (
      <figure className="saturation-preview" aria-labelledby={title}>
        <figcaption id={title} className="saturation-preview-title">Transfer preview</figcaption>
        <span className="saturation-preview-note">Settings unavailable.</span>
      </figure>
    );
  }

  const { limit, points } = saturationPreview(bank, active);
  const point = (input: number, output: number) => {
    const x = WIDTH / 2 + input * (WIDTH / 2 - INSET);
    const y = HEIGHT / 2 - (output / limit) * (HEIGHT / 2 - INSET);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  };
  const unity = [-1, 1].map(input => point(input, input)).join(" ");
  const curve = points.map(([input, output]) => point(input, output)).join(" ");

  return (
    <figure className="saturation-preview" aria-labelledby={title}>
      <figcaption className="saturation-preview-header">
        <span id={title} className="saturation-preview-title">Transfer preview</span>
        <span className="saturation-preview-legend">{active ? "Unity" : "Bypassed"}</span>
      </figcaption>
      <div className="saturation-preview-axis">
        <span>Output</span>
        <span>−{limit} to +{limit}</span>
      </div>
      <svg className="saturation-preview-plot" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
        <path className="saturation-preview-grid" d={`M${INSET} ${HEIGHT / 2}H${WIDTH - INSET} M${WIDTH / 2} ${INSET}V${HEIGHT - INSET}`} />
        <polyline className="saturation-preview-unity" points={unity} visibility={active ? undefined : "hidden"} />
        <polyline className={active ? "saturation-preview-curve" : "saturation-preview-bypass"} points={curve} />
      </svg>
      <div className="saturation-preview-axis">
        <span>−1</span><span>Input</span><span>+1</span>
      </div>
      <p className="saturation-preview-note">Omits tone, filters, 4× oversampling and timing.</p>
    </figure>
  );
}
