import { useId } from "react";
import { saturationTransfer } from "./saturationModel";

const WIDTH = 224;
const HEIGHT = 82;
const INSET = 3;
const INPUTS = Array.from({ length: 129 }, (_, index) => {
  const x = (index - 64) / 64;
  // Resolve the knee near zero even at the full 48 dB of input gain.
  return x * Math.abs(x);
});

export function SaturationTransferPreview({ bank, active }: Readonly<{
  bank: readonly number[] | null;
  active: boolean;
}>) {
  const title = useId();
  if (!bank) {
    return (
      <figure className="saturation-preview" aria-labelledby={title}>
        <figcaption id={title}>Transfer preview</figcaption>
        <span className="saturation-preview-note">Settings unavailable.</span>
      </figure>
    );
  }

  const nominal = saturationTransfer(bank, true);
  // Keep the scale on bypass, so the change can be compared against the active curve.
  const limit = Math.max(1, Math.ceil(Math.max(-nominal(-1), nominal(1))));
  const point = (input: number, output: number) => {
    const x = WIDTH / 2 + input * (WIDTH / 2 - INSET);
    const y = HEIGHT / 2 - (output / limit) * (HEIGHT / 2 - INSET);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  };
  const endpoints = [-1, 1];
  const unity = endpoints.map(input => point(input, input)).join(" ");
  const transfer = active ? nominal : saturationTransfer(bank, false);
  const curve = (active ? INPUTS : endpoints).map(input => point(input, transfer(input))).join(" ");

  return (
    <figure className="saturation-preview" aria-labelledby={title}>
      <div className="saturation-preview-header">
        <figcaption id={title}>Transfer preview</figcaption>
        <span className="saturation-preview-legend">{active ? "Unity" : "Bypassed"}</span>
      </div>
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
