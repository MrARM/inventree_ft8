declare module 'ft8js' {
  export type Ft8DecodeResult = {
    db: number;
    dt: number;
    df: number;
    text: string;
  };

  export function decode(input: Float32Array): Promise<Ft8DecodeResult[]>;

  export function encode(input: string, frequency: number): Promise<Float32Array | null>;
}
