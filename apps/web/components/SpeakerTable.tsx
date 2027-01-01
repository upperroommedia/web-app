import { pageWithin } from '../hooks/useUrlState';
import { useResultsStart } from '../hooks/useResultsStart';
import {
  DirectoryRows,
  DirectoryRow,
  DirectorySort,
  DirectoryToolbar,
  paginationStyles,
  useCompactDirectory,
} from './Directory';
import { ChangeEvent, MouseEvent } from 'react';
import { useRouter } from '../routing/useRouter';
import Image from './Image';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import AddIcon from '@mui/icons-material/Add';
import CircularProgress from '@mui/material/CircularProgress';
import LinearProgress from '@mui/material/LinearProgress';
import { visuallyHidden } from '@mui/utils';
import { ISpeaker } from '../types/Speaker';
import { Order } from '../context/types';
import { getDefaultSpeakerSortOrder, isSpeakerSortableProperty } from '../utils/algolia/speakerSorting';

interface HeadCell {
  disablePadding: boolean;
  id: keyof ISpeaker;
  label: string;
  numeric: boolean;
  width: string;
}

const headCells: readonly HeadCell[] = [
  { id: 'name', numeric: false, disablePadding: false, label: 'Name', width: '38%' },
  { id: 'sermonCount', numeric: true, disablePadding: false, label: 'Sermon Count', width: '18%' },
  { id: 'listId', numeric: false, disablePadding: false, label: 'List', width: '20%' },
  { id: 'images', numeric: false, disablePadding: false, label: 'Images', width: '24%' },
];

interface SpeakerTableProps {
  speakers: ISpeaker[];
  page: number;
  rowsPerPage: number;
  totalSpeakers: number;
  handlePageChange: (newPage: number) => void;
  handleChangeRowsPerPage: (event: ChangeEvent<HTMLInputElement>) => Promise<void>;
  handleSort: (property: keyof ISpeaker, order: Order) => Promise<void>;
  sortOrder: Order;
  sortProperty: keyof ISpeaker;
  searchValue: string;
  onSearchChange: (value: string) => void;
  onAddSpeaker: () => void;
  loading?: boolean;
}

const SpeakerTableHead = ({
  order,
  orderBy,
  onRequestSort,
}: {
  order: Order;
  orderBy: string;
  onRequestSort: (event: MouseEvent<HTMLElement>, property: keyof ISpeaker) => void;
}) => {
  const createSortHandler = (property: keyof ISpeaker) => (event: MouseEvent<HTMLElement>) => {
    onRequestSort(event, property);
  };

  return (
    <TableHead>
      <TableRow>
        {headCells.map((headCell) =>
          headCell.id === 'name' || headCell.id === 'sermonCount' ? (
            <TableCell
              align="center"
              key={headCell.id}
              sortDirection={orderBy === headCell.id ? order : false}
              sx={{ width: headCell.width }}
            >
              <TableSortLabel
                onClick={createSortHandler(headCell.id)}
                active={orderBy === headCell.id}
                direction={orderBy === headCell.id ? order : 'asc'}
                hideSortIcon={false}
              >
                {headCell.label}
                {orderBy === headCell.id ? (
                  <Box component="span" sx={visuallyHidden}>
                    {order === 'desc' ? 'sorted descending' : 'sorted ascending'}
                  </Box>
                ) : null}
              </TableSortLabel>
            </TableCell>
          ) : (
            <TableCell align="center" key={headCell.id} sx={{ width: headCell.width }}>
              {headCell.label}
            </TableCell>
          )
        )}
      </TableRow>
    </TableHead>
  );
};

const SpeakerTable = ({
  speakers,
  page,
  rowsPerPage,
  totalSpeakers,
  handlePageChange,
  handleChangeRowsPerPage,
  handleSort,
  sortOrder,
  sortProperty,
  searchValue,
  onSearchChange,
  onAddSpeaker,
  loading = false,
}: SpeakerTableProps) => {
  const router = useRouter();
  const { anchor, returnToStart } = useResultsStart();
  const compact = useCompactDirectory();
  const showInitialLoadingState = loading && speakers.length === 0;
  const showBackgroundLoadingState = loading && speakers.length > 0;

  const handleRequestSort = async (_: MouseEvent<HTMLElement>, property: keyof ISpeaker) => {
    const nextOrder =
      sortProperty === property
        ? sortOrder === 'asc'
          ? 'desc'
          : 'asc'
        : isSpeakerSortableProperty(property)
        ? getDefaultSpeakerSortOrder(property)
        : 'asc';
    await handleSort(property, nextOrder);
  };

  return (
    <Box width={1} display="flex" justifyContent="center">
      <Card {...anchor} aria-labelledby="tableTitle" sx={{ width: 1 }}>
        <DirectoryToolbar
          title="Speakers"
          search={searchValue}
          onSearch={onSearchChange}
          actions={
            <Button variant="contained" startIcon={<AddIcon />} onClick={onAddSpeaker}>
              Add Speaker
            </Button>
          }
        />
        <Box position="relative">
          {showBackgroundLoadingState ? (
            <LinearProgress
              sx={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                zIndex: 2,
                pointerEvents: 'none',
              }}
            />
          ) : null}
          {compact ? (
            <>
              <DirectorySort
                options={[
                  { id: 'name', label: 'Name' },
                  { id: 'sermonCount', label: 'Sermon count' },
                ]}
                field={sortProperty}
                order={sortOrder}
                onChange={handleSort}
              />
              <DirectoryRows
                loading={showInitialLoadingState}
                empty={searchValue ? 'No speakers found matching the current filters' : 'No speakers found'}
              >
                {speakers.map((speaker) => (
                  <DirectoryRow
                    key={speaker.id}
                    title={speaker.name}
                    images={speaker.images}
                    subtitle={(speaker.sermonCount || 0) + (speaker.sermonCount === 1 ? ' sermon' : ' sermons')}
                    onOpen={() => router.push('/admin/speakers/' + speaker.id)}
                    details={speaker.listId ? 'List ID · ' + speaker.listId : undefined}
                  />
                ))}
              </DirectoryRows>
            </>
          ) : (
            <TableContainer>
              <Table sx={{ minWidth: 750, tableLayout: 'fixed' }} aria-labelledby="tableTitle" size="medium">
                <SpeakerTableHead order={sortOrder} orderBy={sortProperty} onRequestSort={handleRequestSort} />
                <TableBody>
                  {showInitialLoadingState ? (
                    <TableRow>
                      <TableCell colSpan={4} align="center">
                        <Box display="flex" justifyContent="center" py={4}>
                          <CircularProgress />
                        </Box>
                      </TableCell>
                    </TableRow>
                  ) : speakers.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} align="center">
                        <Typography color="text.secondary" py={4}>
                          {searchValue ? `No speakers found matching "${searchValue}"` : 'No speakers found'}
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    speakers.map((speaker) => (
                      <TableRow
                        hover
                        onClick={() => router.push(`/admin/speakers/${speaker.id}`)}
                        tabIndex={-1}
                        key={speaker.id}
                        sx={{ cursor: 'pointer' }}
                      >
                        <TableCell
                          align="center"
                          component="th"
                          scope="row"
                          padding="none"
                          sx={{
                            width: headCells[0].width,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {speaker.name}
                        </TableCell>
                        <TableCell align="center" sx={{ width: headCells[1].width }}>
                          {speaker.sermonCount || 0}
                        </TableCell>
                        <TableCell
                          align="center"
                          sx={{
                            width: headCells[2].width,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {speaker.listId || 'No list'}
                        </TableCell>
                        <TableCell sx={{ width: headCells[3].width }}>
                          <Box display="flex" justifyContent="center" gap={1}>
                            {['square', 'wide', 'banner'].map((type, index) => {
                              const image = speaker.images?.find((candidate) => candidate.type === type);
                              return (
                                <Box
                                  key={image?.id || `${speaker.id}-${type}-${index}`}
                                  sx={{
                                    borderRadius: 1,
                                    overflow: 'hidden',
                                    position: 'relative',
                                    width: 44,
                                    height: 44,
                                    bgcolor: image?.averageColorHex || 'background.default',
                                    border: '1px solid',
                                    borderColor: 'divider',
                                  }}
                                >
                                  {image && (
                                    <Image
                                      src={image.downloadLink}
                                      image={image}
                                      alt={`Image of ${image.name}`}
                                      width={44}
                                      height={44}
                                      style={{ objectFit: 'contain' }}
                                    />
                                  )}
                                </Box>
                              );
                            })}
                          </Box>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </Box>
        <TablePagination
          labelRowsPerPage="Rows"
          sx={paginationStyles}
          rowsPerPageOptions={[25, 50, 100]}
          component="div"
          count={totalSpeakers}
          rowsPerPage={rowsPerPage}
          page={pageWithin(page, rowsPerPage, totalSpeakers)}
          onPageChange={(_, newPage) => {
            handlePageChange(newPage);
            returnToStart();
          }}
          onRowsPerPageChange={(event: ChangeEvent<HTMLInputElement>) => {
            void handleChangeRowsPerPage(event);
            returnToStart();
          }}
        />
      </Card>
    </Box>
  );
};

export default SpeakerTable;
