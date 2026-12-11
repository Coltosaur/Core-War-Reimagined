import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import EvolutionChart from './EvolutionChart';

const history = [
  { generation: 0, best: 0.1, mean: 0.05 },
  { generation: 1, best: 0.4, mean: 0.2 },
  { generation: 2, best: 0.75, mean: 0.5 },
];

describe('EvolutionChart', () => {
  it('renders nothing without data', () => {
    const { container } = render(<EvolutionChart history={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('summarises the latest generation and offers a table view', () => {
    render(<EvolutionChart history={history} />);
    expect(screen.getByRole('img')).toHaveAccessibleName(
      'Fitness over 3 generations: best 75%, mean 50% in the latest',
    );
    const rows = screen
      .getAllByRole('row')
      .slice(1)
      .map((r) => r.textContent);
    expect(rows).toEqual(['110%5%', '240%20%', '375%50%']);
    expect(screen.getByText('best')).toBeInTheDocument();
    expect(screen.getByText('mean')).toBeInTheDocument();
  });

  it('arrow keys move the readout', () => {
    render(<EvolutionChart history={history} />);
    const chart = screen.getByRole('img');
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    expect(screen.getByText('Generation 1: best 10%, mean 5%')).toBeInTheDocument();
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    expect(screen.getByText('Generation 3: best 75%, mean 50%')).toBeInTheDocument();
    fireEvent.blur(chart);
    expect(screen.queryByText(/^Generation \d/)).toBeNull();
  });
});
