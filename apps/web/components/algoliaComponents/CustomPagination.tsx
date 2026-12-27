import Pagination from '@mui/material/Pagination';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme } from '@mui/material/styles';
import { usePagination, UsePaginationProps } from 'react-instantsearch';

const CustomPagination = ({ onNavigate, ...props }: UsePaginationProps & { onNavigate: () => void }) => {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const { currentRefinement, nbPages, refine } = usePagination(props);

  return (
    <Pagination
      sx={{
        my: 2,
        mx: { xs: 0, sm: 2 },
        maxWidth: '100%',
        '& .MuiPagination-ul': {
          flexWrap: 'wrap',
          justifyContent: 'center',
        },
      }}
      variant="outlined"
      shape="rounded"
      color="primary"
      size={isMobile ? 'small' : 'medium'}
      siblingCount={isMobile ? 0 : 1}
      count={nbPages}
      page={currentRefinement + 1}
      onChange={(_, page) => {
        refine(page - 1);
        onNavigate();
      }}
    />
  );
};

export default CustomPagination;
