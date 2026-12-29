import { useState } from "react";
import { Slider } from "../src/kit/Slider";

export function SliderExample() {
  const [swing, setSwing] = useState(38);
  const [zoom, setZoom] = useState(528);
  const [fade, setFade] = useState(2);
  return <div className="gallery-sliders">
    <label>Swing<Slider aria-label="Gallery swing" min={0} max={100} value={swing}
      onChange={event => setSwing(event.currentTarget.valueAsNumber)} /><span>{swing}%</span></label>
    <label>Zoom<Slider aria-label="Gallery zoom" min={96} max={768} step={24} value={zoom}
      onChange={event => setZoom(event.currentTarget.valueAsNumber)} /><span>{zoom}</span></label>
    <label>Fade out<Slider aria-label="Gallery fade out" min={0} max={3} value={fade}
      onChange={event => setFade(event.currentTarget.valueAsNumber)} /><span>{fade}</span></label>
    <label>Fade in<Slider aria-label="Gallery fade in" min={0} max={100} value={20} disabled /><span>20%</span></label>
  </div>;
}
