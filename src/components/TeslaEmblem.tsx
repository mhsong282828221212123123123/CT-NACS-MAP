import teslaLogo from '../assets/tesla.png?no-inline';

export function TeslaEmblem({ size = 16 }: { size?: number }) {
  return (
    <img
      src={teslaLogo}
      width={size}
      height={size}
      alt=""
      draggable={false}
      style={{ display: 'block', flexShrink: 0 }}
    />
  );
}
